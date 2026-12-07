import type { JobStore } from "./db.js";

export interface DownloadNetworkRecord {
  enabled: number;
  encrypted_profile: string | null;
  updated_at: string | null;
  updated_by_user_id: string | null;
  last_test_at: string | null;
  last_test_ip: string | null;
}

export class DownloadNetworkStore {
  constructor(private readonly store: JobStore) {}
  read(): DownloadNetworkRecord {
    return (this.store.database.prepare("SELECT * FROM download_network_settings WHERE id=1").get() as DownloadNetworkRecord | undefined) ?? {
      enabled: 0, encrypted_profile: null, updated_at: null, updated_by_user_id: null,
      last_test_at: null, last_test_ip: null,
    };
  }
  save(enabled: boolean, encrypted: string | null, actor: string | null) {
    this.store.database.prepare(
      "INSERT INTO download_network_settings(id,enabled,encrypted_profile,updated_at,updated_by_user_id) VALUES(1,?,?,?,?) " +
      "ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled,encrypted_profile=excluded.encrypted_profile," +
      "updated_at=excluded.updated_at,updated_by_user_id=excluded.updated_by_user_id",
    ).run(Number(enabled), encrypted, new Date().toISOString(), actor);
  }
  tested(ip: string) {
    this.store.database.prepare("UPDATE download_network_settings SET last_test_at=?,last_test_ip=? WHERE id=1")
      .run(new Date().toISOString(), ip);
  }
  deferDownload(id: string) {
    this.store.database.transaction(() => {
      const changed = this.store.database.prepare(
        "UPDATE jobs SET status='queued',attempts=MAX(0,attempts-1),error=NULL,error_code=NULL,error_detail=NULL,updated_at=?,next_attempt_at=? WHERE id=? AND status='downloading'",
      ).run(new Date().toISOString(), new Date().toISOString(), id);
      if (changed.changes) this.store.addEvent(id, "queued", "Waiting for download network");
    })();
  }
  recoverDownloads() {
    const rows = this.store.database.prepare("SELECT id FROM jobs WHERE status='downloading'").all() as { id: string }[];
    for (const row of rows) this.deferDownload(row.id);
  }
}
