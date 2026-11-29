'use strict';
// Text automation has its own service, signing identity and admission pool.
// It never shares occupied HTTP slots with OCR/audio in ai-main.
const OPERATION = 'ai.bedrock.converse.v1';
const USE_CASES = Object.freeze(['automation_v2_analysis', 'classify_intent', 'confirm_appointment', 'custom',
  'review_response_classification', 'review_response_classifier', 'extract_data', 'summarize_conversation',
  'automation_attention_late_follow_up', 'google_review_reply_draft', 'lead_assistant_reply', 'health_check']);
const REGION = 'eu-south-2';
const HAIKU = 'eu.anthropic.claude-haiku-5-5';
const MODELS = Object.freeze(['eu.amazon.nova-micro-v1:0', 'eu.amazon.nova-lite-v1:0', 'eu.amazon.nova-pro-v1:0', HAIKU]);
const MAX_TIMEOUT_MS = 120000;
module.exports = { OPERATION, USE_CASES, REGION, MODELS, HAIKU, MAX_TIMEOUT_MS };
