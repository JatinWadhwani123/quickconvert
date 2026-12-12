// Stage 7.0: the safety gate for test/mongo.test.js, kept free of any file access
// so it can be tested without a database. It decides whether QC_TEST_MONGO_URI may
// be used; the suite DROPS that database before and after the run. It never reads
// .env (only process.env) and never prints a URI.

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

function databaseName(uri) {
  try {
    return decodeURIComponent(new URL(uri.replace(/^mongodb(\+srv)?:/, "http:")).pathname.slice(1)) || "test";
  } catch {
    return "";
  }
}

// Host names without port, lower case; [] when the address can't be parsed.
function hosts(uri) {
  const match = String(uri).match(/^mongodb(?:\+srv)?:\/\/(?:[^@/]*@)?([^/?]+)/i);
  return match ? match[1].toLowerCase().split(",").map(host => host.replace(/:\d+$/, "")) : [];
}

// Returns a reason to refuse, or null when testUri is safe to use (and to drop).
// productionUri is MONGO_URI as found in the environment (may be empty).
function refusal(testUri, productionUri = "") {
  if (!testUri) return "set QC_TEST_MONGO_URI to a dedicated test database to run";
  if (/^mongodb\+srv:/i.test(testUri)) return "QC_TEST_MONGO_URI must be a local mongod (mongodb://127.0.0.1 or localhost), not an SRV cluster address";
  const list = hosts(testUri);
  if (!list.length || !list.every(host => LOCAL_HOSTS.has(host))) {
    return "QC_TEST_MONGO_URI must point at a local mongod on 127.0.0.1 or localhost";
  }
  const name = databaseName(testUri);
  if (!/test/i.test(name)) return "QC_TEST_MONGO_URI's database name must contain \"test\"";
  if (productionUri) {
    if (productionUri.trim() === testUri.trim()) return "QC_TEST_MONGO_URI is the same address as MONGO_URI";
    // 127.0.0.1 and localhost are the same server.
    const same = host => (LOCAL_HOSTS.has(host) ? "local" : host);
    const ours = list.map(same);
    if (databaseName(productionUri) === name && hosts(productionUri).some(host => ours.includes(same(host)))) {
      return "QC_TEST_MONGO_URI points at the database MONGO_URI uses";
    }
  }
  return null;
}

module.exports = { refusal, databaseName, hosts };
