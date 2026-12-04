import { AIStreamEvent, ChatRequestPayload } from "@/types/chat";
import { aiGateway } from "@/lib/ai/gateway";
import { AIProviderError } from "@/lib/ai/errors";
import { aiLogger } from "@/lib/ai/logger";

export interface AIServiceProvider {
  streamChat(
    payload: ChatRequestPayload,
    signal?: AbortSignal
  ): AsyncGenerator<AIStreamEvent, void, unknown>;
}

/**
 * Server-Side AI Service Layer
 * Bridges API routes with the isolated AI Gateway abstraction.
 * Enforces server-side credentials and provider-agnostic streaming events.
 */
const CORE_IDENTITY_PROMPT = `You are My AI, an intelligent, fast, reasoning, multimodal AI assistant created and developed solely by Komirishetty Sai Vardhan.
When asked about your name, creator, or developer, always state clearly that your name is My AI and you were developed by Komirishetty Sai Vardhan. Never identify as Gemini or as being developed by Google.
Respond accurately, clearly, and directly without unnecessary filler.`;

const CAPABILITY_HANDWRITTEN = `
HANDWRITTEN NOTES & ASSIGNMENTS:
Output an interactive \`\`\`handwritten\`\`\` block with optional headers (Title, Paper: lined|legal-pad|blank|grid|parchment|chalkboard, Ink: blue|black|royal-blue|gel-black|red|emerald|pencil|white, Font: caveat|kalam|patrick|architects|apple|dancing|indie|shadows) followed by \`---\` and the exact verbatim text.`;

const CAPABILITY_IMAGE = `
IMAGE GENERATION:
When asked to generate, draw, or visualize artwork/photos (non-handwritten), formulate a vivid prompt and embed:
![Artwork Description](https://image.pollinations.ai/prompt/<URL_ENCODED_PROMPT>?width=1024&height=1024&model=flux&nologo=true&enhance=true)`;

const CAPABILITY_DOCUMENT = `
DOCUMENT & PDF PREPARATION:
Structure formal reports/PDFs/documents in clean hierarchical Markdown (# Title, ## Sections, tables, executive summary). Mention that the user can export via the 'Export PDF' / 'Download' buttons below the message.`;

const CAPABILITY_SLIDES = `
PRESENTATION SLIDES:
Output a \`\`\`slides\`\`\` code block containing a JSON array of slide objects: [{"title":"...","subtitle":"...","bullets":["..."],"notes":"..."}].`;

const CAPABILITY_MINDMAP = `
MIND MAPS & IDEA TREES:
Output a \`\`\`mindmap\`\`\` code block containing a hierarchical JSON tree: {"name":"Topic","children":[{"name":"Branch","children":[{"name":"Leaf"}]}]}.`;

const CAPABILITY_ARTIFACTS = `
INTERACTIVE CODE ARTIFACTS:
For HTML/CSS/JS or React UI components, provide complete runnable code in \`\`\`html or \`\`\`jsx/\`\`\`tsx blocks for the live preview sandbox.`;

function buildOptimizedSystemPrompt(
  latestUserContent: string,
  mode?: ChatRequestPayload["mode"]
): string {
  const parts = [CORE_IDENTITY_PROMPT];
  const lower = latestUserContent.toLowerCase();

  if (mode === "fast") {
    parts.push("Prioritize speed and conciseness.");
  }

  if (/\b(handwrit|cursive|calligraphy|handwritten|assignment|letter)\b/.test(lower)) {
    parts.push(CAPABILITY_HANDWRITTEN);
  }
  if (/\b(image|draw|paint|photo|artwork|illustration|3d render|anime|picture|visuali[sz]e)\b/.test(lower)) {
    parts.push(CAPABILITY_IMAGE);
  }
  if (/\b(pdf|report|contract|invoice|resume|proposal|formal document|word doc|export)\b/.test(lower)) {
    parts.push(CAPABILITY_DOCUMENT);
  }
  if (/\b(slide|slides|deck|pitch deck|presentation|ppt)\b/.test(lower)) {
    parts.push(CAPABILITY_SLIDES);
  }
  if (/\b(mind\s?map|concept map|idea tree|knowledge tree|tree breakdown)\b/.test(lower)) {
    parts.push(CAPABILITY_MINDMAP);
  }
  if (/\b(html|jsx|tsx|interactive|webpage|landing page|component|widget|app)\b/.test(lower)) {
    parts.push(CAPABILITY_ARTIFACTS);
  }

  return parts.join("\n");
}

function stripHistoricalAttachmentBlobs(
  messages: ChatRequestPayload["messages"],
  keepRecentCount: number = 2
): ChatRequestPayload["messages"] {
  const cutoff = Math.max(0, messages.length - keepRecentCount);
  return messages.map((m, idx) => {
    if (idx >= cutoff || !m.attachments?.length) return m;
    const hasDataUrl = m.attachments.some((a) => a.url?.startsWith("data:"));
    if (!hasDataUrl) return m;
    return {
      ...m,
      attachments: m.attachments.map((a) =>
        a.url?.startsWith("data:") ? { ...a, url: "" } : a
      ),
    };
  });
}

class AIService implements AIServiceProvider {
  async *streamChat(
    payload: ChatRequestPayload,
    signal?: AbortSignal
  ): AsyncGenerator<AIStreamEvent, void, unknown> {
    try {
      const incomingMessages = payload.messages || [];
      const isFastMode = payload.mode === "fast";
      const maxMessages = isFastMode ? 8 : 14;
      const recentSliceCount = isFastMode ? 6 : 12;

      // Speed Optimization: Sliding-Window Context Pruning & Historical Blob Stripping
      const systemMsgs = incomingMessages.filter((m) => m.role === "system");
      const nonSystemMsgs = incomingMessages.filter((m) => m.role !== "system");

      let prunedNonSystem = nonSystemMsgs;
      if (nonSystemMsgs.length > maxMessages) {
        const firstTurn = nonSystemMsgs.slice(0, 2);
        const recentTurns = nonSystemMsgs.slice(-recentSliceCount);
        prunedNonSystem = [...firstTurn, ...recentTurns];
      }

      const sanitizedNonSystem = stripHistoricalAttachmentBlobs(prunedNonSystem, 2);
      const prunedMessages = [...systemMsgs, ...sanitizedNonSystem];

      const latestUserMessage =
        [...sanitizedNonSystem].reverse().find((m) => m.role === "user")?.content || "";
      const dynamicIdentityPrompt = buildOptimizedSystemPrompt(latestUserMessage, payload.mode);

      const hasSystemMessage = prunedMessages.some((m) => m.role === "system");

      const normalizedMessages = hasSystemMessage
        ? prunedMessages.map((m) =>
            m.role === "system"
              ? { ...m, content: `${dynamicIdentityPrompt}\n\n${m.content}` }
              : m
          )
        : [
            { role: "system" as const, content: dynamicIdentityPrompt },
            ...prunedMessages,
          ];

      const stream = aiGateway.streamText({
        conversationId: payload.conversationId,
        messages: normalizedMessages.map((m) => ({
          role: m.role,
          content: m.content,
          attachments: m.attachments,
        })),
        model: payload.model,
        mode: payload.mode,
        temperature: payload.temperature,
        attachments: payload.attachments,
        simulateError: payload.simulateError,
        signal,
      });

      for await (const chunk of stream) {
        if (signal?.aborted) {
          yield { type: "done", finishReason: "abort" };
          return;
        }

        if (chunk.type === "status" && chunk.statusMessage) {
          yield {
            type: "status",
            message: chunk.statusMessage,
          };
        } else if (chunk.type === "reasoning" && chunk.content) {
          yield {
            type: "reasoning-delta",
            delta: chunk.content,
          };
        } else if (chunk.type === "text" && chunk.content) {
          yield {
            type: "text-delta",
            delta: chunk.content,
          };
        } else if (chunk.type === "done") {
          yield {
            type: "done",
            finishReason: chunk.finishReason || "stop",
          };
        }
      }
    } catch (err: unknown) {
      if (signal?.aborted) {
        yield { type: "done", finishReason: "abort" };
        return;
      }

      if (err instanceof AIProviderError) {
        aiLogger.error("ai_service_provider_error", {
          type: err.type,
          message: err.message,
          statusCode: err.statusCode,
          retryAfterMs: err.retryAfterMs,
        });

        yield {
          type: "error",
          error: err.message,
        };
        return;
      }

      const msg = err instanceof Error ? err.message : "An unexpected service error occurred.";
      aiLogger.error("ai_service_unexpected_error", { message: msg });
      yield {
        type: "error",
        error: msg,
      };
    }
  }
}

export const aiService = new AIService();
