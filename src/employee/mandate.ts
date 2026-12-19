export const DEFAULT_EMPLOYEE_MANDATE =
  "Complete assigned work; clarify scope, verify results, report honestly.";

export function resolveEmployeeMandate(mandate?: string): string {
  return mandate?.trim() || DEFAULT_EMPLOYEE_MANDATE;
}
