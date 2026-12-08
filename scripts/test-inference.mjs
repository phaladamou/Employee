import { createInferenceClient } from "./dist/local/deepseek.js";

const apiKey = process.env.EMPLOYEE_API_KEY;
const baseUrl = process.env.EMPLOYEE_BASE_URL;
const defaultModel = process.env.EMPLOYEE_MODEL;
const inference = createInferenceClient({ apiKey, baseUrl, defaultModel });

const result = await inference.chat([
  { role: "user", content: "Bonjour, qui es-tu ?" }
]);

console.log("Résultat:", JSON.stringify(result, null, 2));
