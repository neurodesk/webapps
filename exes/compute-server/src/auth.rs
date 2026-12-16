//! Bearer token authentication.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use axum::extract::{Request, State};
use axum::http::header::AUTHORIZATION;
use axum::middleware::Next;
use axum::response::Response;

use crate::api::{ApiError, AppState};

/// Compares two tokens without leaking the position of the first mismatch.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let a = a.as_bytes();
    let b = b.as_bytes();
    if a.len() != b.len() {
        return false;
    }
    let mut difference = 0u8;
    for (left, right) in a.iter().zip(b) {
        difference |= left ^ right;
    }
    difference == 0
}

/// Extracts credentials only from the Authorization header.
pub fn presented_token(request: &Request) -> Option<String> {
    if let Some(value) = request.headers().get(AUTHORIZATION) {
        let value = value.to_str().ok()?;
        let token = value
            .strip_prefix("Bearer ")
            .or_else(|| value.strip_prefix("bearer "))?;
        return Some(token.trim().to_string());
    }
    None
}

/// Middleware that rejects requests without a valid token.
pub async fn require_token(
    State(state): State<AppState>,
    request: Request,
    next: Next,
) -> Result<Response, ApiError> {
    let token =
        presented_token(&request).ok_or_else(|| ApiError::unauthorized("missing bearer token"))?;
    let owner = state
        .sessions
        .authenticate(&token)
        .ok_or_else(|| ApiError::unauthorized("invalid or revoked client token"))?;
    let mut request = request;
    request.extensions_mut().insert(Owner(owner));
    request.extensions_mut().insert(Credential(token));
    Ok(next.run(request).await)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_comparison() {
        assert!(constant_time_eq("abc", "abc"));
        assert!(!constant_time_eq("abc", "abd"));
        assert!(!constant_time_eq("abc", "abcd"));
    }

    #[test]
    fn rejects_query_credentials() {
        let request = Request::builder()
            .uri("/api/v1/jobs/1/events?token=a%20b")
            .body(axum::body::Body::empty())
            .unwrap();
        assert_eq!(presented_token(&request).as_deref(), None);
        let request = Request::builder()
            .uri("/api/v1/jobs/1?token=x")
            .body(axum::body::Body::empty())
            .unwrap();
        assert_eq!(presented_token(&request), None);
        let request = Request::builder()
            .uri("/api/v1/jobs/1")
            .header(AUTHORIZATION, "Bearer secret")
            .body(axum::body::Body::empty())
            .unwrap();
        assert_eq!(presented_token(&request).as_deref(), Some("secret"));
    }
}

/// The owner of the authenticated request.
#[derive(Clone)]
pub struct Owner(pub String);

/// The bearer credential of the authenticated request.
#[derive(Clone)]
pub struct Credential(pub String);

/// The owner every pairing maps to in single-owner mode.
pub const SINGLE_OWNER: &str = "single-owner";

/// Idle period after which a single-owner credential is revoked.
pub const SESSION_IDLE: Duration = Duration::from_secs(14 * 24 * 3600);

/// Minimum interval between persisted refreshes of a credential's last use.
pub const REFRESH_INTERVAL: Duration = Duration::from_secs(3600);

/// How pairings map to owners and when credentials expire.
#[derive(Debug, Clone, Copy)]
pub struct SessionPolicy {
    /// Every pairing maps to [`SINGLE_OWNER`] and idle credentials expire.
    pub single_owner: bool,
    /// Idle period after which a single-owner credential is revoked.
    pub idle: Duration,
}

/// Creation mode recorded for an owner in `owners.json`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OwnerMode {
    Pairing,
    Single,
    Unknown,
}

/// Durable provenance of a client owner.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct OwnerProvenance {
    pub created_mode: OwnerMode,
    pub shared_ever: bool,
    pub issued_credentials: u64,
}

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct Session {
    token: String,
    client_id: String,
    /// Unix milliseconds of the last persisted use.
    #[serde(default)]
    last_used: Option<i64>,
    #[serde(default)]
    created_mode: Option<OwnerMode>,
}

struct Entry {
    session: Session,
    /// Unix milliseconds of the last use, refreshed in memory on every request.
    last_used: i64,
}

struct SessionState {
    entries: Vec<Entry>,
    owners: BTreeMap<String, OwnerProvenance>,
}

/// Durable credentials and owner provenance, keyed by credential.
pub struct Sessions {
    path: PathBuf,
    owners_path: PathBuf,
    policy: SessionPolicy,
    state: Mutex<SessionState>,
}

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn millis(duration: Duration) -> i64 {
    i64::try_from(duration.as_millis()).unwrap_or(i64::MAX)
}

impl Sessions {
    /// Loads `sessions.json` and `owners.json` from the data directory.
    pub fn load(dir: &Path, policy: SessionPolicy) -> std::io::Result<Self> {
        let path = dir.join("sessions.json");
        let owners_path = dir.join("owners.json");
        let records: Vec<Session> = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => return Err(error),
        };
        let mut owners: BTreeMap<String, OwnerProvenance> = match std::fs::read(&owners_path) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error),
        };
        let mut live_counts: BTreeMap<String, u64> = BTreeMap::new();
        for record in &records {
            *live_counts.entry(record.client_id.clone()).or_insert(0) += 1;
        }
        let mut owners_dirty = false;
        for (client_id, count) in &live_counts {
            let entry = owners.entry(client_id.clone()).or_insert_with(|| {
                owners_dirty = true;
                let inferred = if client_id == SINGLE_OWNER {
                    OwnerMode::Single
                } else {
                    OwnerMode::Unknown
                };
                OwnerProvenance {
                    created_mode: inferred,
                    shared_ever: *count > 1 || client_id == SINGLE_OWNER,
                    issued_credentials: *count,
                }
            });
            if client_id == SINGLE_OWNER
                && (entry.created_mode != OwnerMode::Single || !entry.shared_ever)
            {
                entry.created_mode = OwnerMode::Single;
                entry.shared_ever = true;
                owners_dirty = true;
            }
            if *count > 1 && !entry.shared_ever {
                entry.shared_ever = true;
                owners_dirty = true;
            }
            if *count > entry.issued_credentials {
                entry.issued_credentials = *count;
                owners_dirty = true;
            }
        }
        if owners_dirty {
            crate::durable::write(&owners_path, &owners)?;
        }
        let now = now_millis();
        let entries = records
            .into_iter()
            .map(|session| Entry {
                last_used: session.last_used.unwrap_or(now),
                session,
            })
            .collect();
        Ok(Self {
            path,
            owners_path,
            policy,
            state: Mutex::new(SessionState { entries, owners }),
        })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, SessionState> {
        match self.state.lock() {
            Ok(guard) => guard,
            Err(poisoned) => poisoned.into_inner(),
        }
    }

    fn persist_entries(&self, entries: &[Entry]) -> std::io::Result<()> {
        let records: Vec<&Session> = entries.iter().map(|entry| &entry.session).collect();
        crate::durable::write(&self.path, &records)
    }

    fn persist_owners(&self, owners: &BTreeMap<String, OwnerProvenance>) -> std::io::Result<()> {
        crate::durable::write(&self.owners_path, owners)
    }

    /// The owner of a valid credential. In single-owner mode an idle
    /// credential is revoked here, and use refreshes it.
    pub fn authenticate(&self, token: &str) -> Option<String> {
        let mut guard = self.lock();
        let index = guard
            .entries
            .iter()
            .position(|entry| constant_time_eq(token, &entry.session.token))?;
        if !self.policy.single_owner {
            return Some(guard.entries[index].session.client_id.clone());
        }
        let now = now_millis();
        if now - guard.entries[index].last_used > millis(self.policy.idle) {
            let removed = guard.entries.remove(index);
            if let Err(error) = self.persist_entries(&guard.entries) {
                tracing::error!(%error, "could not persist the revocation of an idle credential");
                guard.entries.insert(index, removed);
            }
            return None;
        }
        guard.entries[index].last_used = now;
        let persisted = guard.entries[index].session.last_used.unwrap_or(0);
        if now - persisted >= millis(REFRESH_INTERVAL) {
            guard.entries[index].session.last_used = Some(now);
            if let Err(error) = self.persist_entries(&guard.entries) {
                tracing::warn!(%error, "could not persist a credential refresh");
                guard.entries[index].session.last_used = Some(persisted);
            }
        }
        Some(guard.entries[index].session.client_id.clone())
    }

    /// Checks whether `owner` (and optionally the presented credential) meets
    /// the PACS archive isolation contract: explicit pairing mode, non-reserved
    /// owner created in pairing mode, never shared across multiple credentials,
    /// and a verified one-to-one binding with the active credential.
    pub fn is_archive_eligible(&self, owner: &str, presented_token: Option<&str>) -> bool {
        if self.policy.single_owner || owner.is_empty() || owner == SINGLE_OWNER {
            return false;
        }
        let guard = self.lock();
        let Some(prov) = guard.owners.get(owner) else {
            return false;
        };
        if prov.created_mode != OwnerMode::Pairing
            || prov.shared_ever
            || prov.issued_credentials != 1
        {
            return false;
        }
        let live: Vec<&Entry> = guard
            .entries
            .iter()
            .filter(|entry| entry.session.client_id == owner)
            .collect();
        if live.len() > 1 {
            return false;
        }
        if let Some(token) = presented_token {
            live.len() == 1
                && constant_time_eq(token, &live[0].session.token)
                && live[0].session.created_mode == Some(OwnerMode::Pairing)
        } else {
            live.len() == 1 && live[0].session.created_mode == Some(OwnerMode::Pairing)
        }
    }

    /// Returns whether the server is currently running in explicit pairing mode.
    pub fn is_pairing_mode(&self) -> bool {
        !self.policy.single_owner
    }

    /// Creates a credential and returns it with its owner.
    pub fn pair(&self) -> std::io::Result<(String, String)> {
        let mut guard = self.lock();
        let (client_id, mode) = if self.policy.single_owner {
            (SINGLE_OWNER.to_string(), OwnerMode::Single)
        } else {
            let mut candidate = crate::api::new_job_id();
            while candidate == SINGLE_OWNER || guard.owners.contains_key(&candidate) {
                candidate = crate::api::new_job_id();
            }
            (candidate, OwnerMode::Pairing)
        };
        let now = now_millis();
        let session = Session {
            token: format!("{}{}", crate::api::new_job_id(), crate::api::new_job_id()),
            client_id: client_id.clone(),
            last_used: Some(now),
            created_mode: Some(mode),
        };
        let prev_owner = guard.owners.get(&client_id).cloned();
        match guard.owners.get_mut(&client_id) {
            Some(existing) => {
                existing.issued_credentials = existing.issued_credentials.saturating_add(1);
                if existing.issued_credentials > 1 || client_id == SINGLE_OWNER {
                    existing.shared_ever = true;
                }
            }
            None => {
                guard.owners.insert(
                    client_id.clone(),
                    OwnerProvenance {
                        created_mode: mode,
                        shared_ever: mode != OwnerMode::Pairing || client_id == SINGLE_OWNER,
                        issued_credentials: 1,
                    },
                );
            }
        }
        guard.entries.push(Entry {
            session: session.clone(),
            last_used: now,
        });
        if let Err(error) = self.persist_owners(&guard.owners) {
            guard.entries.pop();
            match prev_owner {
                Some(prev) => {
                    guard.owners.insert(client_id, prev);
                }
                None => {
                    guard.owners.remove(&client_id);
                }
            }
            return Err(error);
        }
        if let Err(error) = self.persist_entries(&guard.entries) {
            guard.entries.pop();
            return Err(error);
        }
        Ok((session.token, session.client_id))
    }

    /// Revokes one credential; other credentials of the same owner stay valid.
    pub fn revoke(&self, token: &str) -> std::io::Result<Option<String>> {
        let mut guard = self.lock();
        let Some(index) = guard
            .entries
            .iter()
            .position(|entry| constant_time_eq(token, &entry.session.token))
        else {
            return Ok(None);
        };
        let removed = guard.entries.remove(index);
        let owner = removed.session.client_id.clone();
        if let Err(error) = self.persist_entries(&guard.entries) {
            guard.entries.insert(index, removed);
            return Err(error);
        }
        Ok(Some(owner))
    }

    /// Revokes all live credentials belonging to `owner`.
    pub fn revoke_owner(&self, owner: &str) -> std::io::Result<usize> {
        let mut guard = self.lock();
        let before = guard.entries.len();
        let backup: Vec<Session> = guard.entries.iter().map(|e| e.session.clone()).collect();
        guard
            .entries
            .retain(|entry| entry.session.client_id != owner);
        let removed = before - guard.entries.len();
        if removed == 0 {
            return Ok(0);
        }
        if let Err(error) = self.persist_entries(&guard.entries) {
            let now = now_millis();
            guard.entries = backup
                .into_iter()
                .map(|session| Entry {
                    last_used: session.last_used.unwrap_or(now),
                    session,
                })
                .collect();
            return Err(error);
        }
        Ok(removed)
    }
}

#[cfg(test)]
mod session_tests {
    use super::*;

    fn policy(single_owner: bool, idle: Duration) -> SessionPolicy {
        SessionPolicy { single_owner, idle }
    }

    #[test]
    fn revocation_is_per_credential() {
        let dir = tempfile::tempdir().unwrap();
        for single_owner in [false, true] {
            let sessions = Sessions::load(dir.path(), policy(single_owner, SESSION_IDLE)).unwrap();
            let (first, first_owner) = sessions.pair().unwrap();
            let (second, _) = sessions.pair().unwrap();
            sessions.revoke(&first).unwrap();
            assert!(sessions.authenticate(&first).is_none());
            assert!(sessions.authenticate(&second).is_some());
            if single_owner {
                assert_eq!(first_owner, SINGLE_OWNER);
                assert_eq!(sessions.authenticate(&second).unwrap(), SINGLE_OWNER);
            }
            let reloaded = Sessions::load(dir.path(), policy(single_owner, SESSION_IDLE)).unwrap();
            assert!(reloaded.authenticate(&first).is_none());
            assert!(reloaded.authenticate(&second).is_some());
        }
    }

    #[test]
    fn pairing_mode_mints_an_owner_per_pairing() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Sessions::load(dir.path(), policy(false, SESSION_IDLE)).unwrap();
        let (_, a) = sessions.pair().unwrap();
        let (_, b) = sessions.pair().unwrap();
        assert_ne!(a, b);
    }

    /// Moves a credential's last use (in memory and as persisted) into the past.
    fn age(sessions: &Sessions, token: &str, used: Duration, persisted: Duration) {
        let mut guard = sessions.lock();
        let entry = guard
            .entries
            .iter_mut()
            .find(|entry| entry.session.token == token)
            .unwrap();
        entry.last_used = now_millis() - millis(used);
        entry.session.last_used = Some(now_millis() - millis(persisted));
    }

    #[test]
    fn idle_single_owner_credentials_expire_and_use_refreshes_them() {
        let dir = tempfile::tempdir().unwrap();
        let hour = Duration::from_secs(3600);
        let sessions = Sessions::load(dir.path(), policy(true, hour)).unwrap();
        let (used, _) = sessions.pair().unwrap();
        let (unused, _) = sessions.pair().unwrap();
        age(
            &sessions,
            &used,
            hour - Duration::from_secs(60),
            Duration::ZERO,
        );
        assert!(sessions.authenticate(&used).is_some());
        age(
            &sessions,
            &unused,
            hour + Duration::from_secs(60),
            Duration::ZERO,
        );
        assert!(sessions.authenticate(&unused).is_none());
        let reloaded = Sessions::load(dir.path(), policy(true, hour)).unwrap();
        assert!(reloaded.authenticate(&unused).is_none());
        assert!(reloaded.authenticate(&used).is_some());
        let pairing = Sessions::load(dir.path(), policy(false, hour)).unwrap();
        age(&pairing, &used, 10 * hour, 10 * hour);
        assert!(pairing.authenticate(&used).is_some());
    }

    #[test]
    fn refreshes_are_persisted_at_most_hourly() {
        let dir = tempfile::tempdir().unwrap();
        let sessions = Sessions::load(dir.path(), policy(true, SESSION_IDLE)).unwrap();
        let (token, _) = sessions.pair().unwrap();
        let before = std::fs::read(dir.path().join("sessions.json")).unwrap();
        std::thread::sleep(Duration::from_millis(5));
        assert!(sessions.authenticate(&token).is_some());
        assert_eq!(
            std::fs::read(dir.path().join("sessions.json")).unwrap(),
            before
        );
    }

    #[test]
    fn archive_eligibility_rejects_single_owner_shared_and_legacy_provenance() {
        let dir = tempfile::tempdir().unwrap();
        // Create two credentials in single-owner mode.
        let single = Sessions::load(dir.path(), policy(true, SESSION_IDLE)).unwrap();
        let (tok1, owner1) = single.pair().unwrap();
        let (tok2, _) = single.pair().unwrap();
        assert!(!single.is_archive_eligible(&owner1, Some(&tok1)));

        // Restart in pairing mode: surviving shared credentials stay ineligible even after revoking one.
        let pairing = Sessions::load(dir.path(), policy(false, SESSION_IDLE)).unwrap();
        assert!(!pairing.is_archive_eligible(&owner1, Some(&tok1)));
        assert!(!pairing.is_archive_eligible(&owner1, Some(&tok2)));
        pairing.revoke(&tok2).unwrap();
        assert!(!pairing.is_archive_eligible(&owner1, Some(&tok1)));

        // Fresh pairing in pairing mode is eligible.
        let (fresh_tok, fresh_owner) = pairing.pair().unwrap();
        assert!(pairing.is_archive_eligible(&fresh_owner, Some(&fresh_tok)));
        // Restarting back into single-owner mode disables eligibility.
        let back_single = Sessions::load(dir.path(), policy(true, SESSION_IDLE)).unwrap();
        assert!(!back_single.is_archive_eligible(&fresh_owner, Some(&fresh_tok)));

        // Legacy sessions.json without owners.json has Unknown provenance -> ineligible.
        let legacy_dir = tempfile::tempdir().unwrap();
        std::fs::write(
            legacy_dir.path().join("sessions.json"),
            r#"[{"token":"legacytok","client_id":"legacyowner"}]"#,
        )
        .unwrap();
        let legacy = Sessions::load(legacy_dir.path(), policy(false, SESSION_IDLE)).unwrap();
        assert_eq!(
            legacy.authenticate("legacytok").as_deref(),
            Some("legacyowner")
        );
        assert!(!legacy.is_archive_eligible("legacyowner", Some("legacytok")));
    }
}
