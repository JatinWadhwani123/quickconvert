// Startup check: do the live collections have exactly the indexes the models declare?
//
// Why (incident 2026-12-14): production's sessions collection still had a UNIQUE index
// on tokenHash from an older session schema. New sessions have no tokenHash, so MongoDB
// treated every one as tokenHash: null and only one session could exist: every other
// sign-in failed with E11000. The same collection had a legacy expiresAt_1 without TTL,
// so Mongoose's autoIndex could not create the TTL version (the conflict was silent).
//
// The check runs once after MongoDB connects and caches its result; /health/ready reads
// the cached status and never queries indexes per request. It only reads: it never drops,
// creates or changes an index. Findings are logged by collection, index name and key
// pattern only, never with document data.

const STATUS = { PENDING: "pending", OK: "ok", MISMATCH: "mismatch", ERROR: "error" };
let cached = { status: STATUS.PENDING, findings: [], checkedAt: null };

// MongoDB's default index name: { user: 1, deviceId: 1 } -> "user_1_deviceId_1".
const defaultName = key => Object.entries(key).map(([field, dir]) => `${field}_${dir}`).join("_");
// Key patterns compare by field order and direction ({ a: 1, b: 1 } is not { b: 1, a: 1 }).
const keyId = key => JSON.stringify(Object.entries(key));

// The options that change what an index does. Others (v, background, name) are ignored.
function options(spec) {
  return {
    unique: Boolean(spec.unique),
    sparse: Boolean(spec.sparse),
    expireAfterSeconds: Number.isFinite(spec.expireAfterSeconds) ? spec.expireAfterSeconds : null,
    partialFilterExpression: spec.partialFilterExpression ? JSON.stringify(spec.partialFilterExpression) : null
  };
}

// What a model declares: [{ key, name, options }]. The _id index is implicit everywhere
// and is left out on both sides.
function declaredIndexes(Model) {
  return Model.schema.indexes().map(([key, opts = {}]) => ({ key, name: opts.name || defaultName(key), options: options(opts) }));
}

// What a collection has, from collection.indexes() (MongoDB's listIndexes format).
function actualIndexes(list) {
  return list
    .filter(spec => keyId(spec.key) !== keyId({ _id: 1 }))
    .map(spec => ({ key: spec.key, name: spec.name || defaultName(spec.key), options: options(spec) }));
}

// Pure comparison. Returns findings, each one of:
//  { kind: "unexpected", name, key, unique }   in the database, not declared (unique ones break inserts)
//  { kind: "options", name, key, expected, actual }   same key pattern, different behavior (e.g. missing TTL)
//  { kind: "missing", name, key }   declared, not in the database
function compareIndexes(declared, actual) {
  const findings = [];
  const wanted = new Map(declared.map(index => [keyId(index.key), index]));
  const present = new Map(actual.map(index => [keyId(index.key), index]));
  for (const [id, index] of present) {
    const expected = wanted.get(id);
    if (!expected) {
      findings.push({ kind: "unexpected", name: index.name, key: index.key, unique: index.options.unique });
      continue;
    }
    const differs = Object.keys(expected.options).filter(option => expected.options[option] !== index.options[option]);
    if (differs.length) {
      const pick = source => Object.fromEntries(differs.map(option => [option, source.options[option]]));
      findings.push({ kind: "options", name: index.name, key: index.key, expected: pick(expected), actual: pick(index) });
    }
  }
  for (const [id, index] of wanted) {
    if (!present.has(id)) findings.push({ kind: "missing", name: index.name, key: index.key });
  }
  return findings;
}

const MESSAGES = {
  unexpected: finding => (finding.unique
    ? "Database index check: unexpected UNIQUE index (not declared by the model; it can make inserts fail)"
    : "Database index check: unexpected index (not declared by the model)"),
  options: () => "Database index check: index options differ from the model (for example a missing TTL)",
  missing: () => "Database index check: declared index is missing"
};

// Runs once after MongoDB connects. `models` defaults to the account models.
async function runIndexCheck({ logger, models } = {}) {
  const list = models || [require("../models/user"), require("../models/team"), require("../models/session")];
  const findings = [];
  try {
    for (const Model of list) {
      const collection = Model.collection.collectionName;
      // Let Mongoose's automatic index build finish first. A failed build (for example
      // an existing index with the same name and other options) is logged, not thrown.
      try {
        await Model.init();
      } catch (err) {
        logger?.error({ collection, err: { name: err?.name, code: err?.code, codeName: err?.codeName } },
          "Database index check: automatic index creation failed");
      }
      let live = [];
      try {
        live = await Model.collection.indexes();
      } catch (err) {
        if (err?.codeName !== "NamespaceNotFound" && err?.code !== 26) throw err;
      }
      for (const finding of compareIndexes(declaredIndexes(Model), actualIndexes(live))) {
        findings.push({ collection, ...finding });
        logger?.warn({ collection, ...finding }, MESSAGES[finding.kind](finding));
      }
    }
    cached = { status: findings.length ? STATUS.MISMATCH : STATUS.OK, findings, checkedAt: new Date() };
    if (!findings.length) logger?.info({ collections: list.map(Model => Model.collection.collectionName) }, "Database index check: indexes match the models");
  } catch (err) {
    cached = { status: STATUS.ERROR, findings, checkedAt: new Date() };
    logger?.warn({ err: { name: err?.name, code: err?.code, codeName: err?.codeName } }, "Database index check could not run");
  }
  return cached;
}

const indexStatus = () => cached.status;
const resetIndexCheck = () => { cached = { status: STATUS.PENDING, findings: [], checkedAt: null }; };

module.exports = { runIndexCheck, indexStatus, compareIndexes, declaredIndexes, actualIndexes, defaultName, resetIndexCheck, STATUS };
