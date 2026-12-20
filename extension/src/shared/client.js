// Job port client shared by the toast (content script) and the popup card.
// Owns the chrome.runtime port, and survives the service worker being shut
// down mid-job by reconnecting and asking it to resume.
(() => {
  const RDS = (globalThis.RDS ||= {});

  /**
   * @param {{ onJob: (job: object) => void, onGone?: () => void }} handlers
   *   onJob  — every job update from the background.
   *   onGone — the extension was reloaded/removed, or the job no longer exists.
   * @returns {{ capture(magnet: string, source: string): void,
   *             action(action: string): void,
   *             close(): void,
   *             readonly job: object|null }}
   */
  RDS.connectJob = function connectJob({ onJob, onGone }) {
    let port = null;
    let job = null;
    let closed = false;
    let pending = null; // capture request not yet acknowledged by a job update
    let retries = 0;

    function gone() {
      if (closed) return;
      closed = true;
      port = null;
      onGone?.();
    }

    function open() {
      try {
        port = chrome.runtime.connect({ name: RDS.PORT });
      } catch {
        return gone(); // extension context invalidated
      }
      port.onMessage.addListener((msg) => {
        if (closed || !msg) return;
        if (msg.type === 'job') {
          retries = 0;
          pending = null;
          job = msg.job;
          onJob(job);
        } else if (msg.type === 'gone') {
          gone();
        }
      });
      port.onDisconnect.addListener(() => {
        void chrome.runtime.lastError;
        port = null;
        if (closed) return;
        // The service worker went away. Reconnect unless the job is finished.
        const settled = job && !RDS.TRANSIENT_PHASES.includes(job.phase) && job.phase !== RDS.PHASE.WAITING && job.phase !== RDS.PHASE.DOWNLOADING;
        if (settled) return;
        if (!chrome.runtime?.id || retries++ > 5) return gone();
        setTimeout(() => {
          if (closed) return;
          open();
          if (!port) return;
          if (job) send({ type: 'resume', jobId: job.id });
          else if (pending) send(pending);
        }, 150 * retries);
      });
    }

    function send(msg) {
      try {
        port?.postMessage(msg);
      } catch {
        /* disconnect handler deals with it */
      }
    }

    open();

    return {
      get job() {
        return job;
      },
      capture(magnet, source) {
        pending = { type: 'capture', magnet, source };
        send(pending);
      },
      action(action) {
        if (!port && !closed) {
          open();
          if (job) send({ type: 'resume', jobId: job.id });
        }
        send({ type: 'action', action });
      },
      close() {
        if (closed) return;
        closed = true;
        try {
          port?.disconnect();
        } catch {
          /* already gone */
        }
        port = null;
      },
    };
  };
})();
