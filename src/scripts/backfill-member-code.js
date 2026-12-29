/**
 * Controlled, idempotent backfill script for immutable `Member.memberCode` (`MC-YYYY-XXXXXX`).
 *
 * SAFETY:
 * - Dry-run by default. Pass `--apply` explicitly to write to MongoDB.
 * - Connects with `autoIndex: false` so no indexes are accidentally created.
 * - Never overwrites an existing `memberCode`.
 * - Never modifies existing `abmmId` or `kshetra` values.
 * - Reconciles yearly `counters` against the highest existing `memberCode` sequence per IST year.
 * - Uses a MongoDB transaction per member assignment (counter update + conditional member update).
 *
 * Usage:
 *   node src/scripts/backfill-member-code.js           # dry-run summary only
 *   node src/scripts/backfill-member-code.js --apply   # requires explicit approval
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import mongoose from "mongoose";
import { getEnv } from "../config/env.js";
import { Counter } from "../models/Counter.js";
import { Member } from "../models/Member.js";
import {
  formatMemberCode,
  getIstYear,
  getMemberCodeCounterId,
  MEMBER_CODE_REGEX,
} from "../utils/memberCode.js";

function parseExistingSequence(memberCode) {
  if (typeof memberCode !== "string" || !MEMBER_CODE_REGEX.test(memberCode)) return null;
  const [, yearStr, seqStr] = memberCode.split("-");
  return {
    year: Number(yearStr),
    seq: Number(seqStr),
  };
}

export async function runMemberCodeBackfill({
  MemberModel = Member,
  CounterModel = Counter,
  apply = false,
  runInTransaction,
} = {}) {
  const txRunner =
    runInTransaction ||
    (async (work) => {
      const session = await mongoose.startSession();
      try {
        let out;
        await session.withTransaction(async () => {
          out = await work(session);
        });
        return out;
      } finally {
        await session.endSession();
      }
    });

  // 1. Inspect existing memberCodes to establish safe per-year sequence floor
  const existingCoded = await MemberModel.find({
    memberCode: { $exists: true, $ne: null },
  })
    .select("memberCode")
    .lean();

  const maxExistingSeqByYear = new Map();
  for (const doc of existingCoded) {
    const parsed = parseExistingSequence(doc.memberCode);
    if (!parsed) continue;
    const prev = maxExistingSeqByYear.get(parsed.year) || 0;
    if (parsed.seq > prev) maxExistingSeqByYear.set(parsed.year, parsed.seq);
  }

  // 2. Load eligible members in deterministic creation order
  const eligible = await MemberModel.find({
    $or: [{ memberCode: { $exists: false } }, { memberCode: null }],
  })
    .select("_id createdAt memberCode")
    .sort({ createdAt: 1, _id: 1 })
    .lean();

  const summary = {
    mode: apply ? "apply" : "dry-run",
    existingWithCode: existingCoded.length,
    eligible: eligible.length,
    assigned: 0,
    skipped: 0,
    failed: 0,
    plannedByYear: {},
    failures: [],
  };

  // Track next planned sequence per year for dry-run reporting
  const plannedCounterByYear = new Map();
  for (const [year, maxSeq] of maxExistingSeqByYear.entries()) {
    const counterDoc = await CounterModel.findById(getMemberCodeCounterId(year)).lean();
    plannedCounterByYear.set(year, Math.max(counterDoc?.seq || 0, maxSeq));
  }

  for (const member of eligible) {
    const year = getIstYear(member.createdAt || new Date());
    const counterId = getMemberCodeCounterId(year);

    if (!apply) {
      if (!plannedCounterByYear.has(year)) {
        const counterDoc = await CounterModel.findById(counterId).lean();
        const floor = Math.max(counterDoc?.seq || 0, maxExistingSeqByYear.get(year) || 0);
        plannedCounterByYear.set(year, floor);
      }
      const nextSeq = plannedCounterByYear.get(year) + 1;
      plannedCounterByYear.set(year, nextSeq);
      // Validate format & overflow during dry-run as well
      formatMemberCode(year, nextSeq);
      summary.plannedByYear[year] = (summary.plannedByYear[year] || 0) + 1;
      continue;
    }

    try {
      const outcome = await txRunner(async (session) => {
        const current = await MemberModel.findOne({ _id: member._id })
          .select("_id memberCode")
          .session(session);
        if (!current || current.memberCode) {
          return { skipped: true };
        }

        const existingCounter = await CounterModel.findById(counterId).session(session);
        const minSeq = maxExistingSeqByYear.get(year) || 0;
        const baseSeq = Math.max(existingCounter?.seq || 0, minSeq);
        const nextSeq = baseSeq + 1;
        const nextCode = formatMemberCode(year, nextSeq);

        await CounterModel.findOneAndUpdate(
          { _id: counterId },
          { $set: { seq: nextSeq } },
          { upsert: true, returnDocument: "after", session }
        );

        // `overwriteImmutable: true` is used EXCLUSIVELY here because `Member.memberCode`
        // is `immutable: true`. The filter strictly matches missing/null values so an
        // existing `memberCode` can NEVER be overwritten.
        const updated = await MemberModel.findOneAndUpdate(
          {
            _id: member._id,
            $or: [{ memberCode: { $exists: false } }, { memberCode: null }],
          },
          { $set: { memberCode: nextCode } },
          {
            returnDocument: "after",
            overwriteImmutable: true,
            runValidators: true,
            session,
          }
        );

        if (!updated) {
          throw new Error("Member state changed concurrently during backfill");
        }
        if (updated.memberCode !== nextCode) {
          throw new Error(
            `Expected updated memberCode '${nextCode}' but got '${updated.memberCode ?? "null"}'`
          );
        }

        // Read back within the same transaction to fail closed if persistence was skipped.
        const persisted = await MemberModel.findOne({ _id: member._id })
          .select("_id memberCode")
          .session(session);
        if (!persisted || persisted.memberCode !== nextCode) {
          throw new Error(
            `Persisted memberCode verification failed inside transaction for '${nextCode}'`
          );
        }

        return { skipped: false, memberCode: nextCode, nextSeq };
      });

      // Update summary and sequence floor strictly AFTER the transaction commits.
      if (outcome.skipped) {
        summary.skipped += 1;
      } else {
        const prevMax = maxExistingSeqByYear.get(year) || 0;
        if (outcome.nextSeq > prevMax) {
          maxExistingSeqByYear.set(year, outcome.nextSeq);
        }
        summary.assigned += 1;
        summary.plannedByYear[year] = (summary.plannedByYear[year] || 0) + 1;
      }
    } catch (err) {
      summary.failed += 1;
      summary.failures.push({
        memberId: member._id?.toString?.() || String(member._id),
        reason: err?.message || "Unknown error",
      });
    }
  }

  return summary;
}

async function main() {
  dotenv.config();
  const env = getEnv();
  const apply = process.argv.includes("--apply");
  if (!env.mongo.uri) {
    console.error("MONGODB_URI is required to run memberCode backfill.");
    process.exitCode = 1;
    return;
  }

  await mongoose.connect(env.mongo.uri, {
    dbName: env.mongo.dbName,
    autoIndex: false,
  });

  try {
    const summary = await runMemberCodeBackfill({ apply });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await mongoose.disconnect();
  }
}

const currentFilePath = fileURLToPath(import.meta.url);
const isDirectExecution =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === currentFilePath;
if (isDirectExecution) {
  main().catch((err) => {
    console.error("Backfill failed:", err?.message || err);
    process.exitCode = 1;
  });
}
