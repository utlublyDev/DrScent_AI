import { END, START, StateGraph } from '@langchain/langgraph';
import { ChatOpenAI } from '@langchain/openai';
import { screenInput } from '@drscent/security';
import type { LlmClientConfig } from '../llm';
import {
  AgentStateAnnotation,
  classificationSchema,
  type AgentResult,
  type AgentState,
  type Classification,
} from './agent-state';
import {
  buildAnswerPrompt,
  buildAnswerPromptWithFacts,
  buildChips,
  buildClarifyReply,
  buildClassificationPrompt,
  buildEscalationReply,
  buildNeedEmailReply,
  buildNoDataReply,
  buildPolicyReply,
  buildSystemPrompt,
} from './prompts';
import { planTurn, type TurnPlan } from './plan';
import { detectPolicyConflicts } from './knowledge';
import { baseLanguage, findLanguageViolations, languageName, normalizeLanguageCode } from './language';
import type { BusinessFacts, CommerceTools, KnowledgeSearchResult, KnowledgeTools, PolicyFact, ProductFact } from './tools';
import type { ProductCard } from './agent-state';

export interface GraphOptions {
  llm: LlmClientConfig;
  /** Below this classification confidence the agent hands over instead of guessing. */
  confidenceThreshold?: number;
  /**
   * Real business lookups (products, orders). When absent the graph keeps its old
   * behaviour: every factual question escalates.
   */
  commerce?: CommerceTools;
  /** Phase 16: the tenant's knowledge retrieval (catalog PDF + website). Absent = no lookup. */
  knowledge?: KnowledgeTools;
}

/** Recent turns the classifier sees. The answer node still gets the full history. */
const CLASSIFY_HISTORY_TURNS = 6;

/**
 * The supervisor graph.
 *
 *   START -> classify -> (answer | escalate) -> END
 *
 * Deliberately small: one model, two decisions, zero improvisation. Business tools
 * (orders, product search, policies) are added in Phases 6-7 and will hang off the
 * escalate branch as additional conditional edges.
 */
export class CustomerServiceGraph {
  private readonly model: ChatOpenAI;
  private readonly classifyModel: ChatOpenAI;
  private readonly modelName: string;
  private readonly confidenceThreshold: number;
  private readonly commerce: CommerceTools | undefined;
  private readonly knowledge: KnowledgeTools | undefined;
  private readonly graph;

  constructor(options: GraphOptions) {
    const configuration = {
      baseURL: options.llm.baseUrl,
      ...(options.llm.apiKey ? { apiKey: options.llm.apiKey } : {}),
    };
    // Measured on Ollama Cloud: this endpoint honours `reasoning_effort: "none"` and
    // drops the hidden reasoning block entirely (118 -> 30 completion tokens on the
    // classifier, identical JSON, 1.34s -> 1.10s). Without it the model "thinks" before
    // every greeting, and with a max_tokens cap the thinking can even consume the whole
    // budget and return empty content.
    const modelKwargs = options.llm.reasoningEffort
      ? ({ reasoning_effort: options.llm.reasoningEffort } as Record<string, unknown>)
      : undefined;
    const answerTokens = options.llm.maxOutputTokens ?? 512;

    this.model = new ChatOpenAI({
      model: options.llm.defaultModel,
      temperature: 0.2,
      maxTokens: answerTokens,
      ...(modelKwargs ? { modelKwargs } : {}),
      // Any OpenAI-compatible endpoint: Ollama (local or cloud), OpenAI, vLLM...
      configuration,
    });
    // The classifier only emits ~40 tokens of JSON - a separate, tighter budget keeps a
    // broken model from spending the reply's budget on a classification.
    this.classifyModel = new ChatOpenAI({
      model: options.llm.defaultModel,
      temperature: 0,
      maxTokens: Math.min(answerTokens, 256),
      ...(modelKwargs ? { modelKwargs } : {}),
      configuration,
    });
    this.modelName = options.llm.defaultModel;
    this.confidenceThreshold = options.confidenceThreshold ?? 0.55;
    this.commerce = options.commerce;
    this.knowledge = options.knowledge;

    this.graph = new StateGraph(AgentStateAnnotation)
      .addNode('screen', (state: AgentState) => this.screen(state))
      // Named `planner`, not `plan`: LangGraph forbids a node that shares a name with a state channel.
      .addNode('planner', (state: AgentState) => this.plan(state))
      .addNode('classify', async (state: AgentState) => this.classify(state))
      .addNode('tools', async (state: AgentState) => this.gather(state))
      .addNode('answer', async (state: AgentState) => this.answer(state))
      .addNode('clarify', (state: AgentState) => this.clarify(state))
      .addNode('escalate', async (state: AgentState) => this.escalate(state))
      .addEdge(START, 'screen')
      // A suspicious message never reaches the model: it is escalated and journalled.
      .addConditionalEdges('screen', (state: AgentState) => (state.security?.verdict === 'suspicious' ? 'escalate' : 'planner'), {
        planner: 'planner',
        escalate: 'escalate',
      })
      // The planner decides the route before the model speaks (Phase 14, Fix B). The classifier
      // still runs: it supplies the English catalogue words and the language for the answer.
      .addEdge('planner', 'classify')
      .addConditionalEdges('classify', (state: AgentState) => this.route(state), {
        tools: 'tools',
        answer: 'answer',
        clarify: 'clarify',
        escalate: 'escalate',
      })
      // A tool may resolve the turn without the model (e.g. "send me your email first"):
      // then the node already wrote the reply and we go straight to END.
      // A tool that came back empty never becomes an answer either: the customer gets the
      // honest "I could not find it" reply and a human owns the thread.
      .addConditionalEdges(
        'tools',
        (state: AgentState) => {
          if (state.reply) return 'end';
          // Policy facts are answered in code (shipping options / payment providers), so the
          // model never restates a policy it was not given.
          if (state.facts?.kind === 'policy') return 'clarify';
          // An offers question with no live promotion gets a deterministic "nothing on right
          // now" plus the best sellers, never a model sentence that could imply a discount.
          if (state.facts?.source?.startsWith('offers:')) return 'clarify';
          if (state.facts && !state.facts.empty) return 'answer';
          // Nothing found is a question to ask, not a reason to hand the customer over.
          return state.facts ? 'clarify' : 'escalate';
        },
        { end: END, answer: 'answer', clarify: 'clarify', escalate: 'escalate' },
      )
      .addEdge('answer', END)
      .addEdge('clarify', END)
      .addEdge('escalate', END)
      .compile();
  }

  async invoke(request: AgentState['request']): Promise<AgentResult> {
    const started = Date.now();
    const final = await this.graph.invoke({ request });
    const classification = final.classification as Classification;
    const facts = final.facts as BusinessFacts | null;
    const language = classification?.language ?? request.language;
    const decision = final.decision ?? 'escalate';

    // Cards come from a tool result and nothing else, so a card can never show a price or
    // an image the store did not return. Chips are deterministic copy (buildChips).
    const cards =
      facts?.kind === 'products' && facts.products?.length ? facts.products.map(toProductCard) : undefined;
    const chips = buildChips(classification?.intent ?? 'other', language, request.channel, {
      hasCards: Boolean(cards?.length),
      escalated: decision === 'escalate',
    });

    return {
      decision,
      intent: classification?.intent ?? 'other',
      confidence: classification?.confidence ?? 0,
      language,
      reply: final.reply ?? '',
      escalationReason: final.escalationReason ?? null,
      usage: final.usage ?? { calls: 0, promptTokens: 0, completionTokens: 0 },
      latencyMs: Date.now() - started,
      model: this.modelName,
      planReason: final.plan?.reason ?? 'unknown',
      ...(facts
        ? {
            factCount:
              facts.kind === 'policy'
                ? (facts.policy?.options.length ?? 0)
                : facts.kind === 'knowledge'
                  ? (facts.knowledge?.chunks.length ?? 0)
                  : (facts.products?.length ?? 0) + (facts.orders?.length ?? 0) + (facts.knowledge?.chunks.length ?? 0),
            factsKind: facts.kind,
          }
        : {}),
      ...(facts?.kind === 'policy' && facts.policy
        ? {
            policy: {
              topic: facts.policy.topic,
              market: facts.policy.marketName ?? facts.policy.market ?? null,
              source: facts.policy.source ?? null,
              fee: facts.policy.fee?.amount ?? null,
              freeOver: facts.policy.freeOver?.amount ?? null,
              eta: facts.policy.eta ?? null,
              cod: facts.policy.cod ? { available: facts.policy.cod.available, fee: facts.policy.cod.fee?.amount ?? null } : null,
              methods: facts.policy.methods ?? facts.policy.options.map((o) => o.name),
            },
          }
        : {}),
      ...(facts?.knowledge
        ? {
            knowledge: {
              query: facts.knowledge.query,
              locale: facts.knowledge.locale,
              localeUsed: facts.knowledge.localeUsed,
              fallbackToEnglish: facts.knowledge.fallbackToEnglish,
              topK: facts.knowledge.topK,
              threshold: facts.knowledge.threshold,
              citations: facts.knowledge.chunks.map((c) => ({
                id: c.id,
                source: c.source,
                kind: c.kind ?? null,
                title: c.title ?? null,
                url: c.url ?? null,
                page: c.page ?? null,
                printedPage: c.printedPage ?? null,
                locale: c.locale,
                score: Number(c.score.toFixed(3)),
                vectorScore: c.vectorScore ?? null,
                keywordScore: c.keywordScore ?? null,
                productHandle: c.productHandle ?? null,
              })),
              conflicts: facts.knowledge.conflicts ?? [],
            },
          }
        : {}),
      ...(cards?.length ? { cards } : {}),
      ...(chips.length ? { chips } : {}),
    };
  }

  // ------------------------------------------------------------------ nodes

  /** Deterministic layer 1: no model call, no cost, no chance of being talked out of it. */
  private screen(state: AgentState): Partial<AgentState> {
    return { security: screenInput(state.request.message) };
  }

  /**
   * Deterministic first pass (Phase 14): pattern matching decides intent and route before the
   * model is asked anything, so a shopping question can never be escalated because a
   * classifier felt unsure.
   */
  private plan(state: AgentState): Partial<AgentState> {
    return { plan: planTurn(state.request) };
  }

  private async classify(state: AgentState): Promise<Partial<AgentState>> {
    // The classifier only judges the LAST message; older turns are context, and carrying
    // all 12 of them costs prompt tokens on every single reply for no accuracy gain.
    const request =
      state.request.history.length > CLASSIFY_HISTORY_TURNS
        ? { ...state.request, history: state.request.history.slice(-CLASSIFY_HISTORY_TURNS) }
        : state.request;
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [
      { role: 'system', content: buildSystemPrompt(request) },
      { role: 'user', content: buildClassificationPrompt(request) },
    ];

    let usage = state.usage;
    let classification: Classification | null = null;

    // This endpoint does not honour json_schema/function calling (measured: it wraps
    // the object in markdown), so we ask for bare JSON, extract it, validate it with
    // Zod, and retry once with a repair instruction. If it still fails we do NOT
    // guess - the graph escalates to a human.
    for (let attempt = 0; attempt < 2 && !classification; attempt += 1) {
      const response = await this.classifyModel.invoke(
        attempt === 0
          ? messages
          : [
              ...messages,
              { role: 'user', content: 'Your previous reply was not valid JSON. Respond again with ONLY the JSON object.' },
            ],
      );
      usage = addUsage(usage, {
        promptTokens: response.usage_metadata?.input_tokens ?? 0,
        completionTokens: response.usage_metadata?.output_tokens ?? 0,
      });
      classification = parseClassification(contentToText(response.content), request);
    }

    return {
      classification:
        classification ?? {
          intent: 'other',
          language: normalizeLanguageCode(undefined, request.language, request.message),
          confidence: 0,
          requiresBusinessData: true,
          requiresHuman: true,
          reason: 'classifier output could not be parsed; escalating rather than guessing',
        },
      usage,
    };
  }

  /**
   * Routing is the planner's call now, and only the planner's (Phase 14, Fix B).
   *
   * The old version read `classification.requiresHuman` and `confidence < threshold` as
   * "hand this to a person". Measured live: 12 of 13 escalations were shopping questions the
   * store could have answered, including the verbatim "What diffuser do you recommend for a
   * living room?". Confidence now buys a clarifying question, never a hand-off.
   */
  private route(state: AgentState): 'tools' | 'answer' | 'clarify' | 'escalate' {
    const plan = state.plan;
    if (!plan) return 'answer';

    if (plan.action === 'escalate') return 'escalate';

    // Phase 16: knowledge questions route to knowledge_search before any answer.
    if (plan.action === 'knowledge') return this.knowledge ? 'tools' : 'clarify';

    if (plan.action === 'product' || plan.action === 'order' || plan.action === 'best_sellers' || plan.action === 'offers') {
      if (this.commerce) return 'tools';
      // Combined product + knowledge question with the catalogue off: knowledge still answers.
      return plan.knowledgeQuery && this.knowledge ? 'tools' : 'clarify';
    }

    // Delivery / payment / returns: answered from the store's own shipping and payment
    // configuration, with one question when the city is missing. Never a hand-off, and never
    // the model's guess at a policy - the `tools` node collects the facts and `clarify`
    // writes the sentence in code.
    if (plan.action === 'policy') return this.commerce?.policy ? 'tools' : 'answer';

    // Low confidence on a message the planner could not place: ask, do not transfer.
    return 'answer';
  }

  /**
   * Calls exactly one tool, chosen by intent. A tool failure is not an error for the
   * caller: `facts: null` routes straight to escalation, so a Medusa outage degrades to
   * "a colleague will check" instead of a wrong price.
   */
  private async gather(state: AgentState): Promise<Partial<AgentState>> {
    const classification = state.classification as Classification;
    const plan = state.plan;
    if (!plan) return { facts: null };
    if (!this.commerce && !this.knowledge) return { facts: null };
    // The market the customer named beats the page context: "delivery to Riyadh" answered
    // with Saudi options, not every GCC option at once.
    const market = plan.market ?? state.request.pageContext?.market ?? null;
    const locale: 'ar' | 'en' = baseLanguage(classification?.language ?? state.request.language) === 'ar' ? 'ar' : 'en';
    const productHandle = state.request.pageContext?.productHandle ?? null;
    /**
     * Phase 16 knowledge lookup: retrieval + the approved policy config (so warranty/delivery
     * numbers come from the owner config and any copy conflict is journalled with both values).
     */
    const loadKnowledge = async (query: string) => {
      if (!this.knowledge) return { knowledge: null as KnowledgeSearchResult | null, policy: null as PolicyFact | null };
      const [res, policy] = await Promise.all([
        this.knowledge.knowledgeSearch({ query, locale, tenantId: state.request.tenantId, productHandle }).catch(() => null),
        this.commerce?.policy ? this.commerce.policy('delivery', market ?? undefined).catch(() => null) : Promise.resolve(null),
      ]);
      if (!res) return { knowledge: null, policy };
      const conflicts = policy ? detectPolicyConflicts(res.chunks, policy) : [];
      return { knowledge: { ...res, conflicts } as KnowledgeSearchResult, policy };
    };

    try {
      if (plan.action === 'knowledge') {
        const { knowledge, policy } = await loadKnowledge(plan.knowledgeQuery ?? state.request.message);
        if (!knowledge) return { facts: null };
        return {
          facts: {
            kind: 'knowledge',
            currency: 'aed',
            knowledge,
            ...(policy ? { policy } : {}),
            empty: knowledge.empty || knowledge.chunks.length === 0,
          },
        };
      }

      if (plan.action === 'best_sellers') {
        if (!this.commerce) return { facts: null };
        const result = await this.commerce.bestSellers?.({ limit: 5 });
        if (!result) return { facts: null };
        return {
          facts: {
            kind: 'products',
            currency: result.products[0]?.currency?.toLowerCase() ?? 'aed',
            products: result.products,
            empty: result.products.length === 0,
            source: result.source,
            // No collection, no sales history and no configured list: say it, do not invent one.
            ...(result.source === 'none'
              ? { note: 'There is no curated best-seller list for this store yet. Do not present anything as a best seller; ask what kind of product they want instead.' }
              : { note: 'These are the store\'s best sellers (real products ranked by the store, not by you). Name a few and let the customer pick.' }),
          },
        };
      }

      if (plan.action === 'offers') {
        if (!this.commerce) return { facts: null };
        const offers = await this.commerce.offers?.({ limit: 5 });
        if (!offers) return { facts: null };
        if (offers.products.length > 0) {
          return {
            facts: {
              kind: 'products',
              currency: offers.products[0]?.currency?.toLowerCase() ?? 'aed',
              products: offers.products,
              empty: false,
              source: offers.source,
              note: 'These products are in a live promotion. Quote only the prices listed; never invent a discount percentage or a code.',
            },
          };
        }
        // No promotion is running. Never invent a discount - show the best sellers instead and say so.
        const best = await this.commerce.bestSellers?.({ limit: 5 });
        if (!best || best.products.length === 0) {
          return { facts: { kind: 'products', currency: 'aed', products: [], empty: true, source: 'none' } };
        }
        return {
          facts: {
            kind: 'products',
            currency: best.products[0]?.currency?.toLowerCase() ?? 'aed',
            products: best.products,
            empty: false,
            source: `offers:none/best:${best.source}`,
            note: 'No offer or discount is running right now. Say that plainly in one short sentence, then present these as the current best sellers. Do not imply a discount.',
          },
        };
      }

      if (plan.action === 'policy') {
        const topic = plan.policyTopic ?? 'delivery';
        const fact = await this.commerce?.policy?.(topic, market);
        if (!fact) return { facts: null };
        return { facts: { kind: 'policy', currency: 'aed', policy: fact, empty: fact.options.length === 0 } };
      }

      if (plan.action === 'order' || classification.intent === 'order_status') {
        if (!this.commerce) return { facts: null };
        const { email, emailVerified, phoneDigits } = state.request.customer;
        // Order data is identity-bound: without a verified email the only correct answer is
        // to ask for one. Written in code so the model can never skip the check.
        if (!emailVerified) {
          const language = state.classification?.language ?? state.request.language;
          return {
            decision: 'answer',
            reply: await this.localizeFixed(buildNeedEmailReply(language), language),
            escalationReason: null,
          };
        }
        const orders = await this.commerce.recentOrders({
          email,
          phoneDigits,
          // The number the customer named, if any: "order 19", "#19", "طلبي رقم ١٩".
          // It only decides which of THEIR orders to lead with - the identity filter above
          // already decided whose orders are visible at all.
          orderNumber: extractOrderNumber(state.request.message),
        });
        return {
          facts: { kind: 'orders', currency: orders[0]?.currency?.toLowerCase() ?? 'aed', orders, empty: orders.length === 0 },
        };
      }

      // Catalogue words: the planner's deterministic query first (it already translated
      // Arabic nouns and singularised plurals), then the classifier's suggestion, then the
      // customer's own words.
      const query = (plan.searchQuery ?? classification.searchQuery ?? '').trim() || state.request.message;
      if (!this.commerce) {
        // Combined question with the catalogue off: the knowledge tool can still answer.
        if (plan.knowledgeQuery && this.knowledge) {
          const { knowledge, policy } = await loadKnowledge(plan.knowledgeQuery);
          if (!knowledge) return { facts: null };
          return {
            facts: {
              kind: 'knowledge',
              currency: 'aed',
              knowledge,
              ...(policy ? { policy } : {}),
              empty: knowledge.empty || knowledge.chunks.length === 0,
            },
          };
        }
        return { facts: null };
      }
      // Combined question (Phase 16): price/stock from Medusa, specs/usage/warranty from knowledge.
      const wantsKnowledge = Boolean(plan.knowledgeQuery) && Boolean(this.knowledge);
      const [result, k] = await Promise.all([
        this.commerce.searchProducts(query),
        wantsKnowledge ? loadKnowledge(plan.knowledgeQuery as string) : Promise.resolve({ knowledge: null as KnowledgeSearchResult | null, policy: null as PolicyFact | null }),
      ]);
      const knowledgeEmpty = !k.knowledge || k.knowledge.empty || k.knowledge.chunks.length === 0;
      return {
        facts: {
          kind: 'products',
          currency: result.products[0]?.currency?.toLowerCase() ?? 'aed',
          products: result.products,
          empty: result.products.length === 0 && knowledgeEmpty,
          ...(result.interpretedAs ? { interpretedAs: result.interpretedAs } : {}),
          ...(k.knowledge ? { knowledge: k.knowledge } : {}),
          ...(k.knowledge && k.policy ? { policy: k.policy } : {}),
        },
      };
    } catch {
      // Fail closed: no facts -> escalate with the deterministic holding reply.
      return { facts: null };
    }
  }

  private async answer(state: AgentState): Promise<Partial<AgentState>> {
    const request = state.request;
    const classification = state.classification as Classification;
    const facts = state.facts;
    // The reply follows the language of the customer's latest message (what the classifier
    // read), not the stored profile preference - that mismatch was why Arabic messages could
    // be answered in English and vice versa.
    const language = classification.language;
    const languageLabel = languageName(language);

    const prompt = facts
      ? buildAnswerPromptWithFacts(request, classification, facts, language)
      : buildAnswerPrompt(request, classification, language);
    const messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> = [
      { role: 'system', content: buildSystemPrompt(request, { businessData: Boolean(facts && !facts.empty), language }) },
      ...request.history.map((m) => ({
        role: m.role === 'customer' ? ('user' as const) : ('assistant' as const),
        content: m.content,
      })),
      { role: 'user', content: prompt },
    ];

    let response = await this.model.invoke(messages);
    let usage = addUsage(state.usage, {
      promptTokens: response.usage_metadata?.input_tokens ?? 0,
      completionTokens: response.usage_metadata?.output_tokens ?? 0,
    });
    let text = contentToText(response.content).trim();

    // Deterministic guard: a reply that leaked words from another language is repaired
    // before it can reach the customer, never sent mixed.
    const violations = findLanguageViolations(text, language);
    if (text && violations.length > 0 && response.response_metadata?.finish_reason !== 'length') {
      const repair = await this.model.invoke([
        ...messages,
        { role: 'assistant', content: text },
        {
          role: 'user',
          content:
            `Your reply was not written only in ${languageLabel}: it contains foreign words (${violations.join(', ')}). ` +
            `Rewrite the SAME answer entirely in ${languageLabel}: translate every product name, size, order status, ` +
            `delivery/payment term, city, currency and the brand. Leave only numbers, order numbers, e-mail addresses ` +
            `and URLs as written. Output only the corrected reply.`,
        },
      ]);
      usage = addUsage(usage, {
        promptTokens: repair.usage_metadata?.input_tokens ?? 0,
        completionTokens: repair.usage_metadata?.output_tokens ?? 0,
      });
      const repaired = contentToText(repair.content).trim();
      if (repaired && repair.response_metadata?.finish_reason !== 'length') {
        text = repaired;
        response = repair;
      }
    }

    // An empty or truncated reply must never reach the customer: an empty WhatsApp
    // message looks like the bot broke. Fall back to the deterministic holding reply
    // and let a human own the thread.
    if (!text || response.response_metadata?.finish_reason === 'length') {
      return {
        decision: 'escalate',
        escalationReason: text ? 'answer_truncated' : 'answer_empty',
        reply: await this.localizeFixed(
          buildEscalationReply(language, classifyReason(classification, request)),
          language,
        ),
        usage,
      };
    }
    return { decision: 'answer', reply: text, usage };
  }

  /**
   * The answer-first fallback (Phase 14, Fix B): one question, deterministic, no model, no
   * hand-off. Used when a tool found nothing, when the city is missing for a policy answer,
   * and for offers when no promotion is live.
   */
  private async clarify(state: AgentState): Promise<Partial<AgentState>> {
    const plan = state.plan as TurnPlan | null;
    const language = state.classification?.language ?? state.request.language;
    const isAr = baseLanguage(language) === 'ar';

    if (plan?.action === 'policy' && state.facts?.policy) {
      return {
        decision: 'answer',
        escalationReason: null,
        reply: await this.localizeFixed(
          buildPolicyReply(language, state.facts.policy.topic, state.facts.policy),
          language,
        ),
      };
    }

    // No promotion is live. Say it in code, not in the model's words, and show the best
    // sellers the tool returned with it: an "offers" question must never imply a discount.
    if (plan?.action === 'offers' && state.facts?.kind === 'products' && state.facts.products?.length) {
      return {
        decision: 'answer',
        escalationReason: null,
        reply: await this.localizeFixed(
          isAr
            ? 'ما فيه عروض أو تخفيضات شغّالة حالياً. وهذي الأكثر مبيعاً عندنا اليوم:'
            : 'There are no offers or discounts running right now. These are our best sellers today:',
          language,
        ),
      };
    }

    const kind =
      plan?.action === 'order'
        ? 'order'
        : plan?.action === 'policy'
          ? 'policy'
          : plan?.action === 'knowledge'
            ? 'knowledge'
            : 'product';
    return {
      decision: 'answer',
      escalationReason: null,
      reply: await this.localizeFixed(buildClarifyReply(language, kind, plan?.policyTopic), language),
    };
  }

  private async escalate(state: AgentState): Promise<Partial<AgentState>> {
    const request = state.request;
    const classification = state.classification;
    const facts = state.facts;
    const language = classification?.language ?? request.language;
    // An empty tool result gets its own honest reply, not the generic holding line.
    if (facts?.empty && state.security?.verdict !== 'suspicious') {
      const kind = facts.kind === 'orders' ? ('orders' as const) : ('products' as const);
      return {
        decision: 'escalate',
        escalationReason: facts.kind === 'orders' ? 'order_not_found' : 'product_not_found',
        reply: await this.localizeFixed(buildNoDataReply(language, kind), language),
      };
    }
    const reason =
      state.security?.verdict === 'suspicious' ? 'security_concern' : classifyReason(classification, request);
    return {
      decision: 'escalate',
      escalationReason: reason,
      // Deterministic holding message: no model, no invented facts.
      reply: await this.localizeFixed(buildEscalationReply(language, reason), language),
    };
  }

  /**
   * The fixed replies (escalation, clarification, OTP ask, policy) exist in Arabic and
   * English only. For any other language the English sentence is translated by the model
   * once, so a Russian or French customer never receives English copy.
   */
  private async localizeFixed(text: string, language: string): Promise<string> {
    const base = baseLanguage(language);
    if (base === 'ar' || base === 'en') return text;
    const languageLabel = languageName(language);
    try {
      const response = await this.model.invoke([
        {
          role: 'system',
          content:
            `Translate the message into ${languageLabel}. Output ONLY the translation, written entirely in ${languageLabel}. ` +
            `Translate every word including product names, brand and status words. Keep numbers, order numbers, ` +
            `e-mail addresses and URLs exactly as written. Do not leave any English or Arabic word in the output.`,
        },
        { role: 'user', content: text },
      ]);
      const out = contentToText(response.content).trim();
      return out || text;
    } catch {
      return text;
    }
  }
}

/**
 * The order number the customer named, or null.
 *
 * Customers say "order 19", "#19", "طلبي رقم ١٩", "الاوردر 19". A bare number is NOT treated as
 * an order number: "56.50" or a phone fragment must never be mistaken for one, and the answer
 * node copes fine with the recent-orders list when no number was given.
 */
export function extractOrderNumber(text: string | null | undefined): string | null {
  if (!text) return null;
  const ascii = text.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
  const patterns = [
    /(?:order|اوردر|أوردر|الاوردر|طلبية|طلبي)\s*(?:no\.?|number|رقم|#)?\s*#?\s*(\d{1,6})/i,
    /#\s*(\d{1,6})\b/,
  ];
  for (const re of patterns) {
    const m = re.exec(ascii);
    if (m?.[1]) return String(Number(m[1]));
  }
  return null;
}

/** ProductFact -> ProductCard. Pure projection: no new facts are invented here. */
function toProductCard(p: ProductFact): ProductCard {
  return {
    title: p.title,
    handle: p.handle,
    price: p.price,
    currency: p.currency,
    imageUrl: p.imageUrl ?? null,
    variantId: p.variantId ?? null,
    url: p.url,
    inStock: p.inStock,
    ...(p.variants?.length ? { variants: p.variants.map((v) => ({ ...v })) } : {}),
  };
}

/** Extract the first JSON object from a model reply (fences, prose, markdown are stripped). */
function extractJsonObject(text: string): unknown | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  const candidate = text.slice(start, end + 1);
  try {
    return JSON.parse(candidate);
  } catch {
    // Some models emit smart quotes or trailing commas - one lenient pass.
    const cleaned = candidate.replace(/[“”]/g, '"').replace(/,\s*}/g, '}');
    try {
      return JSON.parse(cleaned);
    } catch {
      return null;
    }
  }
}

function parseClassification(text: string, request: Pick<AgentState['request'], 'language' | 'message'>): Classification | null {
  const json = extractJsonObject(text);
  if (!json) return null;
  const parsed = classificationSchema.safeParse(json);
  if (!parsed.success) return null;
  return {
    ...parsed.data,
    // Normalise whatever the classifier said ("Arabic", "ar-SA", "ru") into a validated ISO
    // code; fall back to the script of the customer's message, never blindly to the profile.
    language: normalizeLanguageCode(parsed.data.language, request.language, request.message),
  };
}

function contentToText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: string }).text === 'string' ? (part as { text: string }).text : ''))
      .join(' ');
  }
  return String(content ?? '');
}

function classifyReason(classification: Classification | null, request: AgentState['request']): string {
  if (!classification) return 'other';
  // On WhatsApp an unverified identity always parks the thread for a human. On the website an
  // anonymous visitor is the normal case: the order path is already gated on a verified email
  // in `gather`, so an unverified visitor may still get product and general answers.
  if (!request.customer.verified && request.channel !== 'WEB') return 'human_request';
  if (classification.requiresHuman) return classification.intent;
  if (classification.requiresBusinessData) return classification.intent;
  if (classification.confidence < 0.55) return 'other';
  return classification.intent;
}

function addUsage(
  current: { calls: number; promptTokens: number; completionTokens: number },
  delta: { promptTokens: number; completionTokens: number },
): { calls: number; promptTokens: number; completionTokens: number } {
  return {
    calls: current.calls + 1,
    promptTokens: current.promptTokens + delta.promptTokens,
    completionTokens: current.completionTokens + delta.completionTokens,
  };
}
