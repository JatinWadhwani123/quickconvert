// Stage 8.2: reports when the database has been unreachable for a while (default
// 2 minutes), once per outage. Short blips (a failover, a brief network drop) that
// recover within the delay are not reported. Only reads the connection's state.
const CONNECTED = 1;

function createDbWatch({ connection, onDown, delayMs = 2 * 60 * 1000, now = () => Date.now() }) {
  let downSince = null;
  let timer = null;
  let reported = false;

  function down() {
    if (downSince === null) downSince = now();
    if (timer || reported) return;
    timer = setTimeout(() => {
      timer = null;
      if (connection.readyState === CONNECTED) { downSince = null; return; }
      reported = true;
      try { onDown({ downForMs: now() - downSince }); } catch { /* reporting must never throw */ }
    }, delayMs);
    timer.unref?.();
  }

  function up() {
    downSince = null;
    reported = false;
    if (timer) { clearTimeout(timer); timer = null; }
  }

  return { down, up, state: () => ({ downSince, reported, waiting: Boolean(timer) }) };
}

module.exports = { createDbWatch };
