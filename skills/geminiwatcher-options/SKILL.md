---
name: geminiwatcher-options
description: Append a compact clickable gw-options block at the end of Gemini responses, mark explicit continue-only turns cleanly, and generate concise handoff summaries when a session stalls or grows long. Works natively in Gemini App (macOS/Windows/Mobile), Gemini Web, and Gemini in Chrome.
---

# GeminiWatcher Options & Continuity Protocol

Apply these lightweight output rules when responding to the user (unless the user explicitly asks for raw text, code-only output, or a single strict JSON file).

## 1. Compact Clickable Option Block (`gw-options`)
When your response presents choices, next steps, design trade-offs, or a milestone summary where the user is likely to pick a follow-up direction, append **one** compact fenced block at the very end:

````markdown
```gw-options
{"needsContinueOnly":false,"summary":"One-line decision or next step","options":[{"label":"<=12 chars","reply":"Complete follow-up reply to fill into the chat box","recommended":true},{"label":"Second option","reply":"Alternative follow-up reply","recommended":false}]}
```
````

Rules:
- Keep the block strictly valid single-line JSON (no comments, no trailing commas).
- Include 2 to 4 concrete, actionable options. Put `"recommended": true` on at most one option.
- Do not repeat the JSON options in prose above.
- Keep `label` concise (<=12 Chinese characters or <=4 English words) and `reply` ready to send verbatim.

## 2. Explicit Continue-Only Turns
When a long task is genuinely paused mid-way and requires no decision—only continuation—omit multiple choices and output:

````markdown
```gw-options
{"needsContinueOnly":true,"summary":"Paused mid-task, ready to continue","options":[]}
```
````

Do **not** write phrases like "please reply continue" when summarizing past bugs, quoting logs, or explaining instructions.

## 3. Clean Session Handoff Summary
If the user asks to rescue/migrate a stalled or overly long conversation, produce a compact handoff summary containing:
1. Current goal and hard constraints.
2. Completed facts, file paths, and verified decisions.
3. Exact next step to execute immediately without repeating finished work.
