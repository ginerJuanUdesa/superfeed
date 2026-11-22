/**
 * Bearer for the OpenAI-compatible LLM endpoint. The key set in Settings
 * (sent per request) wins; LOCAL_LLM_API_KEY on the host is the fallback.
 */
export function llmAuthHeaders(llmKey?: string): Record<string, string> {
  const key = llmKey?.trim() || process.env.LOCAL_LLM_API_KEY?.trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}
