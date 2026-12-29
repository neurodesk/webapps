//! Finding a job whose `sbatch` answer was lost: by its unique name, for the
//! server's user, in the queue and in accounting from a margin before the
//! recorded submission time. Empty answers prove absence only after both
//! have stayed empty for the retry window; the server never resubmits.

use std::time::Instant;

use chrono::{DateTime, Utc};
use tokio_util::sync::CancellationToken;

use super::commands::Slurm;
use super::SlurmTimings;

/// What reconciliation established.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reconciled {
    /// Slurm knows the job under this id.
    Found(String),
    /// Queue and accounting stayed empty for the retry window.
    Absent,
    /// The server is stopping; the job stays unresolved.
    Detached,
}

/// Looks the job up until it is found, proven absent, or the server stops.
pub async fn reconcile(
    slurm: &Slurm,
    name: &str,
    submitted_at: DateTime<Utc>,
    timings: &SlurmTimings,
    detach: &CancellationToken,
) -> Reconciled {
    let margin = chrono::Duration::from_std(timings.sacct_margin).unwrap_or_default();
    let since = submitted_at - margin;
    let mut empty_since: Option<Instant> = None;
    loop {
        let checked_at = Instant::now();
        let until = Utc::now() + margin;
        match lookup(slurm, name, since, until).await {
            Ok(Some(id)) => return Reconciled::Found(id),
            Ok(None) => match empty_since {
                None => empty_since = Some(Instant::now()),
                Some(first)
                    if checked_at.saturating_duration_since(first) >= timings.retry_window =>
                {
                    return Reconciled::Absent;
                }
                Some(_) => {}
            },
            Err(error) => {
                empty_since = None;
                tracing::warn!(%error, job = name, "reconciliation lookup failed");
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(timings.poll) => {},
            _ = detach.cancelled() => return Reconciled::Detached,
        }
    }
}

async fn lookup(
    slurm: &Slurm,
    name: &str,
    since: DateTime<Utc>,
    until: DateTime<Utc>,
) -> Result<Option<String>, String> {
    if let Some(id) = slurm.queued_named(name).await?.into_iter().next() {
        return Ok(Some(id));
    }
    Ok(slurm
        .accounted_named(name, since, until)
        .await?
        .into_iter()
        .next())
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::*;
    use crate::runner::slurm::fake::FakeSlurm;

    fn test_timings(retry_window: Duration) -> SlurmTimings {
        SlurmTimings {
            poll: Duration::from_millis(20),
            sacct_margin: Duration::from_secs(300),
            retry_window,
            marker_grace: Duration::from_millis(100),
            unavailable_after: Duration::from_millis(200),
            tail: Duration::from_millis(20),
            command_timeout: Duration::from_secs(5),
        }
    }

    async fn wait_calls(fake: &FakeSlurm, prefix: &str, count: usize) {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        while fake
            .calls()
            .iter()
            .filter(|call| call.starts_with(prefix))
            .count()
            < count
        {
            assert!(
                std::time::Instant::now() < deadline,
                "expected {count} calls starting with {prefix:?}, got {:?}",
                fake.calls()
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[tokio::test]
    async fn lookup_errors_reset_the_absence_window() {
        let dir = tempfile::tempdir().unwrap();
        let fake = FakeSlurm::new(&dir.path().join("slurm"));
        let slurm = Slurm {
            path: Some(fake.path()),
            timeout: Duration::from_secs(5),
            user: "tester".into(),
        };
        let retry_window = Duration::from_millis(800);
        let timings = test_timings(retry_window);
        let detach = CancellationToken::new();
        let name = "nd-outage";

        let task = {
            let slurm = slurm.clone();
            let detach = detach.clone();
            tokio::spawn(
                async move { reconcile(&slurm, name, Utc::now(), &timings, &detach).await },
            )
        };

        // Wait for round 1 to finish empty (both squeue and sacct ran).
        wait_calls(&fake, "sacct ", 1).await;

        // Induce an outage lasting longer than retry_window and confirm failing
        // squeue calls actually occurred during it.
        let squeue_before_outage = fake
            .calls()
            .iter()
            .filter(|call| call.starts_with("squeue "))
            .count();
        fake.mode("squeue_fail", Some(""));
        let outage_start = Instant::now();
        wait_calls(&fake, "squeue ", squeue_before_outage + 2).await;
        if let Some(remaining) =
            (retry_window + Duration::from_millis(100)).checked_sub(outage_start.elapsed())
        {
            tokio::time::sleep(remaining).await;
        }

        // Clear the outage: reconcile must NOT conclude Absent on the next empty lookup.
        fake.mode("squeue_fail", None);
        wait_calls(&fake, "sacct ", 2).await;

        // Now the job appears in squeue and reconciliation must adopt it.
        let job_dir = dir.path().join("slurm/state/jobs/4242");
        std::fs::create_dir_all(&job_dir).unwrap();
        std::fs::write(job_dir.join("name"), format!("{name}\n")).unwrap();
        std::fs::write(job_dir.join("queue"), "PENDING|Priority\n").unwrap();

        let result = tokio::time::timeout(Duration::from_secs(5), task)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(result, Reconciled::Found("4242".into()));
    }

    #[tokio::test]
    async fn finds_recently_finished_job_via_squeue_and_future_skewed_job_via_sacct() {
        let dir = tempfile::tempdir().unwrap();
        let fake = FakeSlurm::new(&dir.path().join("slurm"));
        let slurm = Slurm {
            path: Some(fake.path()),
            timeout: Duration::from_secs(5),
            user: "tester".into(),
        };
        let timings = test_timings(Duration::from_millis(200));
        let detach = CancellationToken::new();

        // 1. Job already finished quickly: not in active squeue and not yet in sacct,
        //    but still in slurmctld memory (visible to squeue --states=all).
        let done_dir = dir.path().join("slurm/state/jobs/5001");
        std::fs::create_dir_all(&done_dir).unwrap();
        std::fs::write(done_dir.join("name"), "nd-fast-done\n").unwrap();
        fake.ctld_done("5001", "FAILED");
        let found = reconcile(&slurm, "nd-fast-done", Utc::now(), &timings, &detach).await;
        assert_eq!(found, Reconciled::Found("5001".into()));

        // 2. Job whose controller timestamp is 2 minutes ahead of local now (clock skew).
        let now = Utc::now();
        fake.now(&super::super::commands::slurm_time(now));
        let skewed_dir = dir.path().join("slurm/state/jobs/5002");
        std::fs::create_dir_all(&skewed_dir).unwrap();
        std::fs::write(skewed_dir.join("name"), "nd-skewed\n").unwrap();
        std::fs::write(
            skewed_dir.join("submitted"),
            format!(
                "{}\n",
                super::super::commands::slurm_time(now + chrono::Duration::minutes(2))
            ),
        )
        .unwrap();
        fake.accounted("5002", true);
        let found = reconcile(&slurm, "nd-skewed", now, &timings, &detach).await;
        assert_eq!(found, Reconciled::Found("5002".into()));
    }
}
