import express from 'express';

const app = express();
app.use(express.json());

// Check if string is a canonical positive safe integer: "1", "2", never "01", etc.
function isCanonicalPositiveSafeInt(val) {
  if (typeof val !== 'string') return false;
  if (!/^[1-9][0-9]*$/.test(val)) return false;
  const num = Number(val);
  return Number.isSafeInteger(num) && num > 0 && String(num) === val;
}

// Strict ISO-8601 validation: YYYY-MM-DDTHH:mm:ss[.sss](Z|±HH:mm)
function parseIsoTimestamp(str) {
  if (typeof str !== 'string') return null;
  const isoRegex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
  if (!isoRegex.test(str)) return null;
  const parsed = new Date(str);
  return isNaN(parsed.getTime()) ? null : parsed;
}

// Round to 12 decimal places
function round12(num) {
  return Number(Math.round(num + 'e+12') + 'e-12');
}

app.post('/promote', (req, res) => {
  const body = req.body;

  // 1. Basic structural validation for HTTP 400
  if (
    !body ||
    typeof body !== 'object' ||
    typeof body.championVersion !== 'string' ||
    !Array.isArray(body.versions) ||
    !body.policy ||
    typeof body.policy !== 'object' ||
    Array.isArray(body.policy) ||
    typeof body.asOf !== 'string'
  ) {
    return res.status(400).json({ error: 'INVALID_INPUT' });
  }

  const { asOf, championVersion, policy, versions } = body;

  const asOfDate = parseIsoTimestamp(asOf);
  if (!asOfDate) {
    return res.status(400).json({ error: 'INVALID_INPUT' });
  }

  // Check policy required fields
  if (
    typeof policy.datasetDigest !== 'string' || !policy.datasetDigest ||
    typeof policy.schemaDigest !== 'string' || !policy.schemaDigest ||
    !Number.isSafeInteger(policy.maxAgeSeconds) || policy.maxAgeSeconds < 0 ||
    typeof policy.accuracyFloor !== 'number' || !Number.isFinite(policy.accuracyFloor) || policy.accuracyFloor < 0 || policy.accuracyFloor > 1 ||
    typeof policy.maxLatencyMs !== 'number' || !Number.isFinite(policy.maxLatencyMs) || policy.maxLatencyMs < 0 ||
    !Number.isSafeInteger(policy.maxSizeBytes) || policy.maxSizeBytes < 0 ||
    typeof policy.minImprovement !== 'number' || !Number.isFinite(policy.minImprovement) || policy.minImprovement < 0 || policy.minImprovement > 1 ||
    !policy.requiredSlices || typeof policy.requiredSlices !== 'object' || Array.isArray(policy.requiredSlices)
  ) {
    return res.status(400).json({ error: 'INVALID_INPUT' });
  }

  // 2. Scan for duplicate versions & non-canonical versions
  const versionCounts = new Map();
  for (const v of versions) {
    if (v && typeof v.version === 'string') {
      versionCounts.set(v.version, (versionCounts.get(v.version) || 0) + 1);
    }
  }

  const failedGates = {};
  const versionMap = new Map();

  for (const v of versions) {
    const rawVersionKey = (v && typeof v.version === 'string') ? v.version : 'INVALID_VERSION';
    if (!failedGates[rawVersionKey]) {
      failedGates[rawVersionKey] = new Set();
    }
    const gates = failedGates[rawVersionKey];

    if (!v || !isCanonicalPositiveSafeInt(v.version)) {
      gates.add('INVALID_VERSION');
    }

    if (v && typeof v.version === 'string' && (versionCounts.get(v.version) || 0) > 1) {
      gates.add('DUPLICATE_VERSION');
    }

    if (!v || !v.evaluation || typeof v.evaluation !== 'object' || Array.isArray(v.evaluation)) {
      gates.add('MISSING_EVALUATION');
      continue;
    }

    const ev = v.evaluation;

    // Timestamps
    const createdAtDate = parseIsoTimestamp(ev.createdAt);
    if (!createdAtDate) {
      gates.add('INVALID_TIMESTAMP');
    } else {
      const diffSeconds = (asOfDate.getTime() - createdAtDate.getTime()) / 1000;
      if (createdAtDate.getTime() > asOfDate.getTime()) {
        gates.add('FUTURE_EVALUATION');
      } else if (diffSeconds > policy.maxAgeSeconds) {
        gates.add('STALE_EVALUATION');
      }
    }

    // Lineage digests
    if (typeof ev.artifactDigest !== 'string' || typeof v.artifactDigest !== 'string' || ev.artifactDigest !== v.artifactDigest) {
      gates.add('ARTIFACT_MISMATCH');
    }
    if (typeof ev.datasetDigest !== 'string' || ev.datasetDigest !== policy.datasetDigest) {
      gates.add('DATASET_MISMATCH');
    }
    if (typeof ev.schemaDigest !== 'string' || ev.schemaDigest !== policy.schemaDigest) {
      gates.add('SCHEMA_MISMATCH');
    }

    // Finite numeric types & ranges
    const isAccFinite = typeof ev.accuracy === 'number' && Number.isFinite(ev.accuracy);
    const isLatFinite = typeof ev.latencyMs === 'number' && Number.isFinite(ev.latencyMs);
    const isSizeFinite = typeof ev.sizeBytes === 'number' && Number.isFinite(ev.sizeBytes);

    if (!isAccFinite || !isLatFinite || !isSizeFinite) {
      gates.add('NON_FINITE');
    }

    const isAccRange = isAccFinite && ev.accuracy >= 0 && ev.accuracy <= 1;
    const isLatRange = isLatFinite && ev.latencyMs >= 0;
    const isSizeRange = isSizeFinite && Number.isSafeInteger(ev.sizeBytes) && ev.sizeBytes >= 0;

    if (!isAccRange || !isLatRange || !isSizeRange) {
      gates.add('METRIC_RANGE');
    }

    // Aggregate performance gates
    if (isAccRange && ev.accuracy < policy.accuracyFloor) {
      gates.add('ACCURACY_FLOOR');
    }
    if (isLatRange && ev.latencyMs > policy.maxLatencyMs) {
      gates.add('LATENCY_LIMIT');
    }
    if (isSizeRange && ev.sizeBytes > policy.maxSizeBytes) {
      gates.add('SIZE_LIMIT');
    }

    // Slices verification
    const evSlices = ev.slices && typeof ev.slices === 'object' && !Array.isArray(ev.slices) ? ev.slices : null;
    for (const [sliceName, floorVal] of Object.entries(policy.requiredSlices)) {
      if (!evSlices || !(sliceName in evSlices)) {
        gates.add(`MISSING_SLICE:${sliceName}`);
      } else {
        const val = evSlices[sliceName];
        if (typeof val !== 'number' || !Number.isFinite(val) || val < 0 || val > 1) {
          gates.add(`SLICE_RANGE:${sliceName}`);
        } else if (val < floorVal) {
          gates.add(`SLICE_FLOOR:${sliceName}`);
        }
      }
    }

    if (isCanonicalPositiveSafeInt(v.version) && (versionCounts.get(v.version) || 0) === 1) {
      versionMap.set(v.version, v);
    }
  }

  // Format failedGates object with sorted arrays
  const formattedFailedGates = {};
  for (const [ver, gateSet] of Object.entries(failedGates)) {
    formattedFailedGates[ver] = Array.from(gateSet).sort();
  }

  // 3. Collect eligible versions
  const eligibleVersions = [];
  for (const [ver, vObj] of versionMap.entries()) {
    if (formattedFailedGates[ver].length === 0) {
      eligibleVersions.push(vObj);
    }
  }

  const eligibleVersionIds = eligibleVersions.map(v => v.version);

  // 4. Evaluate Champion
  const championObj = versionMap.get(championVersion);
  const isChampionEligible = championObj && formattedFailedGates[championVersion]?.length === 0;

  if (!isChampionEligible) {
    return res.json({
      action: 'block',
      championVersion,
      selectedVersion: null,
      eligibleVersions: eligibleVersionIds,
      failedGates: formattedFailedGates,
      aliasMutation: null,
      evidence: null
    });
  }

  // 5. Rank eligible candidates
  // Sort criteria: accuracy DESC, latency ASC, size ASC, numeric version ASC
  const ranked = [...eligibleVersions].sort((a, b) => {
    if (b.evaluation.accuracy !== a.evaluation.accuracy) {
      return b.evaluation.accuracy - a.evaluation.accuracy;
    }
    if (a.evaluation.latencyMs !== b.evaluation.latencyMs) {
      return a.evaluation.latencyMs - b.evaluation.latencyMs;
    }
    if (a.evaluation.sizeBytes !== b.evaluation.sizeBytes) {
      return a.evaluation.sizeBytes - b.evaluation.sizeBytes;
    }
    return Number(a.version) - Number(b.version);
  });

  const bestVersion = ranked[0];

  if (bestVersion.version === championVersion) {
    return res.json({
      action: 'retain',
      championVersion,
      selectedVersion: championVersion,
      eligibleVersions: eligibleVersionIds,
      failedGates: formattedFailedGates,
      aliasMutation: null,
      evidence: championObj.evaluation
    });
  }

  // Challenger comparison
  const champAcc = championObj.evaluation.accuracy;
  const challAcc = bestVersion.evaluation.accuracy;
  const improvement = round12(challAcc - champAcc);

  if (improvement >= policy.minImprovement) {
    return res.json({
      action: 'promote',
      championVersion,
      selectedVersion: bestVersion.version,
      eligibleVersions: eligibleVersionIds,
      failedGates: formattedFailedGates,
      aliasMutation: {
        alias: 'champion',
        version: bestVersion.version
      },
      evidence: bestVersion.evaluation
    });
  } else {
    return res.json({
      action: 'retain',
      championVersion,
      selectedVersion: championVersion,
      eligibleVersions: eligibleVersionIds,
      failedGates: formattedFailedGates,
      aliasMutation: null,
      evidence: championObj.evaluation
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Promotion gate service listening on port ${PORT}`);
});