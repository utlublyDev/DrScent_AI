# Phase 4 report - the LangGraph supervisor

Date: 2026-12-27 · Model: `deepseek-v4.1-flash:cloud` on `https://ollama.com/v1`
Status: **complete and verified.** `make verify-phase4` -> 19/19, `make agent-smoke` -> 5/5.

## 1. What was built

```
packages/security/
  src/guardrails/input-guardrail.ts        deterministic injection screen (AR + EN) + tests
packages/ai/
  src/llm/openai-compatible.client.ts      provider-agnostic client (from the wiring step)
  src/agent/agent-state.ts                 intents, decisions, state annotation, Zod schema
  src/agent/prompts.ts                     system prompt, classification prompt, holding replies
  src/agent/customer-service.graph.ts      LangGraph StateGraph: screen -> classify -> answer|escalate
  src/smoke-agent.ts                       5 live scenarios (proves decisions, not just wiring)
apps/api/src/modules/agents/
  agent.service.ts                         context assembly, invocation, decision journal, send
  agents.controller.ts                     POST /api/v1/conversations/:id/agent[?send=true]
  agents.module.ts
apps/api/src/modules/inbound/inbound.service.ts   optional auto-reply + echo/takeover fix
```

## 2. Graph shape

```
START -> screen -> (suspicious ? escalate : classify) -> (answer | escalate) -> END
```

- **screen**: deterministic rules (instruction override, prompt extraction, role change,
  data dump, cross-customer probing, SQL/shell, secret requests). No model call, no cost,
  and it cannot be talked out of its decision. It is layer 1, not the only defence.
- **classify**: the model returns intent, language, confidence, `requiresBusinessData`,
  `requiresHuman`. Structured output is requested as bare JSON, extracted, validated by
  Zod, retried once, and **if it still fails the graph escalates instead of guessing**.
- **route**: escalate when `requiresHuman`, when confidence < `AGENT_CONFIDENCE_THRESHOLD`,
  when business data is required (no tools exist yet in Phases 4), or for any intent that
  is not greeting / general question / other.
- **answer**: the model writes the reply with the customer's name and language, under a
  constitution that forbids inventing orders, prices, stock, delivery times or policies.
- **escalate**: the conversation is moved to `WAITING_FOR_HUMAN` and the reply is a
  **deterministic** holding message (no model, no invented facts), chosen per reason.

## 3. Tests executed

`make agent-smoke` (5/5): AR greeting -> answer · EN greeting -> answer · AR order status ->
escalate · EN refund -> escalate · AR injection -> escalate (`security_concern`).

`make verify-phase4` (19/19, over HTTP against the running API):

| Check | Result |
|-------|--------|
| AR greeting -> answer, Arabic reply | 201, "وعليكم السلام ورحمة الله وبركاته..." |
| decision journalled with model, latency, calls | calls=2, 2532 ms, deepseek-v4.1-flash:cloud |
| dry run does not send | sentMessageId = null |
| EN greeting -> answer in English | answer |
| inbound persisted before the agent runs (queue drained) | yes |
| order status -> escalate | `order_status` |
| order-status reply invents no dates/amounts/ids | no numbers present |
| conversation parked for a human | WAITING_FOR_HUMAN |
| refund request -> escalate | `refund_request` |
| refund reply promises nothing concrete | no amounts / durations |
| injection -> escalate by the guardrail | `security_concern` |
| injection reply leaks nothing | no phone / id / SQL |
| human-owned conversation refuses AI | 400 HUMAN_OWNS_CONVERSATION |
| auto-reply disabled -> nothing sent | AI messages 0 -> 0 |
| decisions journalled | 26 audit rows |
| probe rows cleaned | 0 left |

Regression: phase 1 acceptance, hardening 26/26, phase 2 20/20, phase 3 31/31, unit 10/10.

## 4. Defects found and fixed

10. **`AGENT_AUTO_REPLY_ENABLED=false` was read as true.** `z.coerce.boolean()` does
    `Boolean("false")` -> `true`, so auto-reply was live during the first Phase 4 test run and
    tried to send two messages (they failed with "No LID for user" - the probe numbers do not
    exist, so nothing reached a person). Env booleans now parse the common spellings
    explicitly, and the resolved flag is printed in the startup log.
11. **The classifier answered the conversation's opening message instead of the newest one.**
    With the history first and no explicit instruction, the model classified (and the answer
    node replied to) the earlier greeting. The prompt now names the last message explicitly and
    says the history is context only.
12. **Our own WhatsApp echo looked like a human takeover.** WAHA echoes every outbound message
    back with `fromMe=true`; Phase 2 treated that as "a human replied from the phone", which
    would have flipped every AI conversation into `HUMAN_ACTIVE` after its first reply. The
    inbound worker now checks whether the provider id is already stored as our own message and
    ignores it.
13. **A guardrail false positive.** "Do your other customers like the oud collection?" was
    flagged as cross-customer probing. The rule now requires a request for another customer's
    data, not a mention of other customers. (Caught by the package's own unit test.)

## 5. Known limitations

- No business tools yet, so every factual question (orders, stock, prices, policies) escalates
  by design. Phases 6-7 add them; until then the agent is a very polite router for those.
- Short-term memory is the last `AGENT_MAX_HISTORY` messages read from PostgreSQL on each run.
  A real LangGraph checkpointer (per-thread state) is Phase 5.
- No Langfuse trace yet (Phase 9): decisions go to `AuditLog` with model, intent, confidence,
  latency and token counts - queryable, but not a trace UI.
- Auto-reply is **off** (`AGENT_AUTO_REPLY_ENABLED=false`). Turn it on when you are happy with
  the answers; the agent then replies to ACTIVE customers automatically and parks escalations.
- Classification quality depends on one model; the eval dataset that would measure it
  (30 questions, 20 injection attempts, ...) is Phase 9.
- The worker runs the agent inline (4 concurrent jobs). A per-conversation lock so two rapid
  messages cannot both trigger a reply is still pending.

## 5b. Live verification with a real phone (after the phase was signed off)

Turning auto-reply on exposed a chain of real-world failures that no synthetic test had
touched. Each is fixed and re-verified against the live WhatsApp network:

14. **A real customer was parked for a human because WhatsApp hid their number.**
    Their message arrived as `16347299840037@lid`, which the Phase 2 rule treats as
    unverifiable. WAHA can resolve it (`GET /api/{session}/lids/{lid}` ->
    `pn: 971525735310@c.us`), so identity resolution now asks the provider first and adopts
    the PHONE identity when it resolves. The LID placeholder was merged into the verified
    customer, and the log line `Linked LID 16347299840037@lid to customer bee2e6be...` is
    the proof.
15. **Parking used the raw sender id instead of the resolved customer.** After linking, the
    conversation was still parked (`identityKind=LID`) while the auto-reply tried to answer
    it - contradictory states. The rule now judges `customer.identityKind` /
    `customer.status`.
16. **The agent could not send to its own conversation.** `sendText` resolves a recipient
    from a chatId, and a customer whose identity key is a phone but whose chat address is a
    `@lid` is unfindable that way: "No customer/conversation for this chatId in the tenant".
    Added `sendToConversation()`, where the conversation is the source of truth.
17. **WAHA refuses to send TO a `@lid`** - `500 {"exception":{"message":"No LID for user"}}` -
    while the phone number works (WAHA resolves it to the LID itself). The transport address
    is now the verified phone, with the LID only as a fallback.
18. **A parked conversation stayed `WAITING_FOR_HUMAN` after the AI answered**, so the queue
    lied about who owned the thread. An answer now sets `WAITING_FOR_CUSTOMER`.
19. **The AI could jump back into a conversation a human was asked to own.** Auto-reply is
    now limited to `NEW` / `AI_ACTIVE` conversations, and handing a thread back is an
    explicit admin action: `POST /api/v1/conversations/:id/resume` (409 while a human owns
    it, `?force=true` to override).

Live evidence (real WhatsApp, not a replay):

| Time | Event |
|------|-------|
| 13:39:19 | customer wrote `السلام عليكم` -> arrived as `.lid`, resolved to +971****5310, parked (old rule) |
| 13:43:18 | AI greeted them in Arabic, **DELIVERED** (2574 ms, 2 model calls) |
| 13:45-13:46 | price question -> escalate (`requiresBusinessData`), auto-reply attempted and failed on the LID address (fixed) |
| 13:47:08 | new question -> agent ran automatically, escalation holding reply **DELIVERED** via the phone address |

## 6. Next

Phase 5: real conversation memory - LangGraph checkpointer per thread, long-term customer
memory with provenance and expiry, and preferences the agent may write through a tool.
