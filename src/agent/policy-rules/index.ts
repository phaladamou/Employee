// @ts-nocheck
/**
 * Policy Rules Registry
 *
 * Central registry for all policy rules. Aggregates rules from
 * each sub-phase module.
 */

import type { PolicyRule } from "../../types.js";
import { createValidationRules } from "./validation.js";
import { createCommandSafetyRules } from "./command-safety.js";
import { createPathProtectionRules } from "./path-protection.js";
import { createAuthorityRules } from "./authority.js";
import { createRateLimitRules } from "./rate-limits.js";

/**
 * Create the default set of policy rules.
 * Each sub-phase adds its rules here.
 */
export function createDefaultRules(): PolicyRule[] {
  return [
    ...createValidationRules(),
    ...createCommandSafetyRules(),
    ...createPathProtectionRules(),
    ...createAuthorityRules(),
    ...createRateLimitRules(),
  ];
}








