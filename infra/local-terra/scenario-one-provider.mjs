import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const classificationModel = 'gemini-3.5-flash-lite';
export const extractionModel = 'gemini-3.8-flash';
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const endpoint = 'https://api.cheaperinference.com/v1/chat/completions';
const initialOutputLimit = 4096;
export const expandedOutputLimit = 8192;

export function scenarioOneRequest(kind, request) {
  // Extraction is a literal-reading task. Keep OCR and classification on their established profiles.
  return kind === 'value' && request.model === extractionModel ? {...request,reasoningEffort:'low'} : request;
}

function providerCounters(usage, outputTokenLimit) {
  const fields = {
    inputTokens:usage?.prompt_tokens,
    outputTokens:usage?.completion_tokens,
    reasoningTokens:usage?.completion_tokens_details?.reasoning_tokens,
    outputTokenLimit,
  };
  return Object.fromEntries(Object.entries(fields).filter(([,value])=>Number.isSafeInteger(value) && value>=0));
}

export async function cheaperInferenceScenario(env = process.env, fetchCall = fetch) {
  if (env.FACADE_SCENARIO_ONE_ENABLED !== '1') return null;
  const apiKey = env.FACADE_SCENARIO_ONE_KEY_FILE
    ? (await readFile(env.FACADE_SCENARIO_ONE_KEY_FILE, 'utf8')).trim()
    : env.CHEAPER_INFERENCE_API_KEY?.trim();
  if (!apiKey) return null;
  return async ({ model, instruction, content, reasoningEffort, maxTokens = initialOutputLimit,
    requestId = randomUUID(), onDiagnostic = () => {}, onTelemetry = () => {} }) => {
    if (![initialOutputLimit,expandedOutputLimit].includes(maxTokens) ||
        reasoningEffort !== undefined && (model !== extractionModel || reasoningEffort !== 'low'))
      throw Error('scenario_one_invalid_inference_profile');
    let result;
    try {
      result = await fetchCall(endpoint, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(120000),
        headers:{ authorization:'Bearer ' + apiKey, 'content-type':'application/json', 'x-client-request-id':requestId },
        body:JSON.stringify({model,zdr:true,stream:false,max_tokens:maxTokens,
          ...(reasoningEffort && {reasoning:{effort:reasoningEffort}}),
          response_format:{type:'json_object'},
          messages:[{role:'system',content:instruction},{role:'user',content}]}),
      });
    } catch (error) {
      onDiagnostic(error?.name === 'TimeoutError' ? 'provider_timeout_outcome_unknown' : 'provider_network_outcome_unknown');
      throw error;
    }
    if (!result.ok) {
      onDiagnostic('provider_http_' + result.status);
      await result.body?.cancel();
      if ([400,401,402,403,404,422].includes(result.status)) return null;
      throw Error('scenario_one_provider_outcome_unknown');
    }
    const wire = await result.text();
    if (wire.length > 262144) throw Error('scenario_one_response_too_large');
    let response;
    try { response = JSON.parse(wire); }
    catch (error) {
      onDiagnostic('provider_response_invalid');
      throw error;
    }
    onTelemetry(providerCounters(response?.usage,maxTokens));
    const reject = code => { onDiagnostic(code); return null; };
    if (response?.model && response.model.replace(/^google\//u,'') !== model)
      throw Error('scenario_one_provider_model_mismatch');
    if (!Array.isArray(response?.choices) || response.choices.length !== 1)
      return reject('provider_answer_invalid_shape');
    const [answer] = response.choices;
    if (answer?.finish_reason === 'length') return reject('provider_output_limit');
    if (answer?.finish_reason === 'content_filter' || answer?.message?.refusal)
      return reject('provider_answer_refused');
    if (answer?.finish_reason !== 'stop') return reject('provider_finish_unexpected');
    const output = answer.message?.content;
    if (typeof output !== 'string' || !output.trim()) return reject('provider_answer_empty');
    let parsed;
    try { parsed = JSON.parse(output); }
    catch { return reject('provider_answer_invalid_json'); }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed : reject('provider_answer_invalid_shape');
  };
}
