# main.py
import datetime
import logging
import sys
import time
from zoneinfo import ZoneInfo

import pandas as pd

from config import BESA_CLIENTS_LIST_ID, RAW_DATA_FILE, LAST_SYNC_FILE, CLEAN_DATA_DIR, LOG_FILE
from extract import get_all_tasks, get_task_details, get_subtasks
from transform import (
    build_projects_table, build_materials_table, build_services_table, build_labor_table,
    split_clean_tables, clean_project_addresses,
    merge_projects_table, merge_materials_table, merge_services_table,
)
from export import export_to_excel, export_clean_tables_to_excel, export_clean_tables_to_csv
from sync_state import load_last_sync_ts, save_last_sync_ts
from dropbox_upload import upload_files, download_files
from supabase_upload import sync_all, sync_acceptance_status, prune_deleted_projects

UK_TZ = ZoneInfo("Europe/London")

def _uk_time(secs=None):
    # GitHub Actions runners are always UTC regardless of where the machine "is",
    # so timestamps must be explicitly converted to UK time rather than relying on
    # the host's local timezone (which is correct locally but wrong - and wrong by a
    # different amount depending on BST/GMT - on a UTC runner).
    return datetime.datetime.fromtimestamp(secs if secs is not None else time.time(), tz=UK_TZ).timetuple()

LOG_FILE.parent.mkdir(parents=True, exist_ok=True)

if not LOG_FILE.exists():
    # Restore prior log history (e.g. a fresh GitHub Actions runner has none locally)
    # before the FileHandler below opens the file, so new lines append onto the full
    # history instead of starting over. Best-effort: a missing/misconfigured Dropbox
    # integration shouldn't block the pipeline from starting.
    try:
        download_files([LOG_FILE])
    except Exception:
        pass

_log_formatter = logging.Formatter("%(asctime)s [%(levelname)s] %(name)s: %(message)s")
_log_formatter.converter = _uk_time

_stream_handler = logging.StreamHandler()
_stream_handler.setFormatter(_log_formatter)
_file_handler = logging.FileHandler(LOG_FILE, encoding="utf-8")
_file_handler.setFormatter(_log_formatter)

logging.basicConfig(level=logging.INFO, handlers=[_stream_handler, _file_handler])
logger = logging.getLogger(__name__)


def load_previous_raw_tables():
    """Reads back the last full export to merge freshly-fetched rows into. Returns
    (None, None, None) on a first run, or if the file can't be read."""
    if not RAW_DATA_FILE.exists():
        return None, None, None
    try:
        sheets = pd.read_excel(RAW_DATA_FILE, sheet_name=["Projects", "Materials", "Services"])
        return sheets["Projects"], sheets["Materials"], sheets["Services"]
    except (ValueError, OSError) as exc:
        logger.warning("Could not read previous raw data (%s); doing a full fetch", exc)
        return None, None, None


def run_pipeline():
    logger.info("Starting BESA pipeline run")

    if not RAW_DATA_FILE.exists() or not LAST_SYNC_FILE.exists():
        logger.info("No local state found; restoring from Dropbox if available (first run on this machine)")
        download_files([RAW_DATA_FILE, LAST_SYNC_FILE])

    last_sync_ts = load_last_sync_ts()
    run_started_at = int(time.time() * 1000)

    prev_projects_df, prev_materials_df, prev_services_df = load_previous_raw_tables()
    has_baseline = prev_projects_df is not None

    if last_sync_ts and not has_baseline:
        logger.warning(
            "Sync state found but no previous raw data to merge into (%s missing or unreadable); "
            "falling back to a full fetch", RAW_DATA_FILE
        )
        last_sync_ts = None

    if last_sync_ts and "last_activity_at" not in prev_projects_df.columns:
        # Older baselines predate this column, and an incremental run only refreshes
        # changed tasks - so every untouched project would stay blank indefinitely.
        # One full fetch backfills them all; later runs are incremental again.
        logger.info("Previous raw data has no last_activity_at column; doing a full fetch to backfill it")
        last_sync_ts = None

    if last_sync_ts:
        readable_ts = datetime.datetime.fromtimestamp(last_sync_ts / 1000).strftime("%Y-%m-%d %H:%M:%S")
        logger.info("Incremental run: fetching tasks updated since %s", readable_ts)
    else:
        logger.info("No previous sync state found; doing a full fetch")

    all_tasks = get_all_tasks(BESA_CLIENTS_LIST_ID, date_updated_gt=last_sync_ts)
    logger.info("Fetched %d changed tasks", len(all_tasks))

    changed_project_ids = {t["id"] for t in all_tasks}
    detailed_tasks = get_task_details([t["id"] for t in all_tasks])
    subtasks = get_subtasks(BESA_CLIENTS_LIST_ID, date_updated_gt=last_sync_ts)
    logger.info("Fetched details for %d tasks and %d changed subtasks", len(detailed_tasks), len(subtasks))

    new_raw_project_df = build_projects_table(detailed_tasks)
    new_materials_df = build_materials_table(detailed_tasks)

    raw_project_df = merge_projects_table(prev_projects_df, new_raw_project_df)
    materials_df = merge_materials_table(prev_materials_df, new_materials_df, changed_project_ids)

    # Fallback project names for subtasks whose parent project wasn't fetched this run
    if "project_id" in raw_project_df.columns:
        project_names = dict(zip(raw_project_df["project_id"], raw_project_df["project_name"]))
    else:
        project_names = {}
    new_services_df = build_services_table(detailed_tasks, subtasks, fallback_names=project_names)
    services_df = merge_services_table(prev_services_df, new_services_df)

    cln_project_df = clean_project_addresses(raw_project_df)
    # labor_df = build_labor_table(ongoing_tasks, existing_df=None)

    export_to_excel(cln_project_df, materials_df, services_df)

    client_dim, project_dim, project_fact, material_fact, labor_fact = split_clean_tables(
        cln_project_df, materials_df)

    export_clean_tables_to_excel(client_dim, project_dim, project_fact, material_fact)
    export_clean_tables_to_csv(client_dim, project_dim, project_fact, material_fact)

    logger.info("Uploading results to Dropbox")
    upload_files([
        RAW_DATA_FILE,
        LAST_SYNC_FILE,
        CLEAN_DATA_DIR / "besaconstruction_clean_data.xlsx",
        CLEAN_DATA_DIR / "ClientDim.csv",
        CLEAN_DATA_DIR / "ProjectDim.csv",
        CLEAN_DATA_DIR / "ProjectFact.csv",
        CLEAN_DATA_DIR / "ExpenseFact.csv",
    ])

    logger.info("Syncing to Supabase")
    sync_all(client_dim, project_dim, project_fact, material_fact, services_df)

    try:
        sync_acceptance_status()
    except Exception:
        logger.exception("Could not sync acceptance status to app_runs")

    # Deletions can't be spotted from an incremental fetch, so ask ClickUp for
    # the full current id list. This is only the list endpoint - no per-task
    # detail calls - so it stays cheap even though it ignores last_sync_ts.
    try:
        live_ids = [t["id"] for t in get_all_tasks(BESA_CLIENTS_LIST_ID)]
        prune_deleted_projects(live_ids)
    except Exception:
        logger.exception("Could not prune projects deleted in ClickUp; leaving existing rows alone")

    save_last_sync_ts(run_started_at)
    logger.info("Pipeline run completed successfully")


if __name__ == "__main__":
    try:
        run_pipeline()
    except Exception:
        logger.exception("Pipeline run failed")
        sys.exit(1)
    finally:
        # Uploaded last and separately (not as part of run_pipeline's own upload_files
        # call) so it captures the fullest possible log - including the final
        # success/failure line - and still happens even if the pipeline raised above.
        try:
            upload_files([LOG_FILE])
        except Exception:
            logger.exception("Could not upload log file to Dropbox")
