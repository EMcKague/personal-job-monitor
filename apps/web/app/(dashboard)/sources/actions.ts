"use server";

import { requireAdmin } from "../../../src/auth";
import {
  runArchiveSourceAction,
  runCreateSourceAction,
  runPauseSourceAction,
  runReclassifySourceAction,
  runScanSourceNowAction,
  runUpdateSourceAction,
  type SourceActionState,
} from "../../../src/server/source-actions";
import { composeProductionSourceActionRuntime } from "../../../src/server/source-action-runtime";

export async function createSourceAction(
  previous: SourceActionState,
  formData: FormData,
): Promise<SourceActionState> {
  return runCreateSourceAction(previous, formData, {
    authorize: requireAdmin,
    compose: composeProductionSourceActionRuntime,
  });
}

export async function updateSourceAction(
  previous: SourceActionState,
  formData: FormData,
): Promise<SourceActionState> {
  return runUpdateSourceAction(previous, formData, {
    authorize: requireAdmin,
    compose: composeProductionSourceActionRuntime,
  });
}

export async function reclassifySourceAction(
  previous: SourceActionState,
  formData: FormData,
): Promise<SourceActionState> {
  return runReclassifySourceAction(previous, formData, {
    authorize: requireAdmin,
    compose: composeProductionSourceActionRuntime,
  });
}

export async function pauseSourceAction(
  previous: SourceActionState,
  formData: FormData,
): Promise<SourceActionState> {
  return runPauseSourceAction(previous, formData, {
    authorize: requireAdmin,
    compose: composeProductionSourceActionRuntime,
  });
}

export async function archiveSourceAction(
  previous: SourceActionState,
  formData: FormData,
): Promise<SourceActionState> {
  return runArchiveSourceAction(previous, formData, {
    authorize: requireAdmin,
    compose: composeProductionSourceActionRuntime,
  });
}

export async function scanSourceNowAction(
  previous: SourceActionState,
  formData: FormData,
): Promise<SourceActionState> {
  return runScanSourceNowAction(previous, formData, {
    authorize: requireAdmin,
    compose: composeProductionSourceActionRuntime,
  });
}
