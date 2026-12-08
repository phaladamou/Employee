export function loadApiKeyFromConfig(): string | null {
  return process.env.EMPLOYEE_API_KEY || null;
}
export async function provision(...args: any[]): Promise<any> {
  return { apiKey: process.env.EMPLOYEE_API_KEY || "" };
}







