import mongoose from "mongoose";
import { COLLECTIONS } from "../constants/domain.js";

/**
 * Atomic sequence counter collection (`counters`) used for concurrency-safe
 * yearly MConnect Member ID generation (e.g. `_id: "member_code_2026"`).
 */
const counterSchema = new mongoose.Schema(
  {
    _id: {
      type: String,
      required: true,
      trim: true,
      maxlength: 80,
    },
    seq: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
  },
  {
    collection: COLLECTIONS.COUNTERS,
    timestamps: true,
    versionKey: false,
  }
);

export const Counter = mongoose.models.Counter || mongoose.model("Counter", counterSchema);
