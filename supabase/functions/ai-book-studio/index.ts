import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json; charset=utf-8",
};

function jsonResponse(body: Record<string, unknown>, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

function getOutputText(response: any): string {
  if (typeof response?.output_text === "string" && response.output_text.trim()) {
    return response.output_text.trim();
  }
  const parts: string[] = [];
  for (const item of response?.output ?? []) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part?.type === "output_text" && typeof part.text === "string") parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

function getPublishableKey(): string {
  const keys = Deno.env.get("SUPABASE_PUBLISHABLE_KEYS");
  if (keys) {
    try {
      const parsed = JSON.parse(keys);
      if (parsed.default) return parsed.default;
    } catch {
      // Fall through to the legacy anon key.
    }
  }
  return Deno.env.get("SUPABASE_ANON_KEY") ?? "";
}

function buildInstructions(action: string, project: any): string {
  const base =
    "You are the professional co-author and educational editor inside Interactive Readers JV. " +
    "Create engaging, age-appropriate English graded readers for English-language learners. " +
    "Respect the requested CEFR level strictly (A1, A2, B1, B2, or C1), use vocabulary and grammar appropriate to it, " +
    "maintain continuity of characters and plot, and avoid copying copyrighted works or imitating living authors. " +
    "The book itself must be written in English. In the conversation, explain editorial choices in Spanish unless the creator asks otherwise. " +
    "Do not claim that content has been saved unless the application confirms it.";
  const details =
    "\n\nPROJECT DETAILS\nTitle: " + project.title +
    "\nCore idea: " + project.theme +
    "\nCEFR level: " + project.level +
    "\nPlanned chapters: " + project.chapter_count +
    "\nNarrative style: " + project.style +
    "\nMain characters: " + (project.characters || "To be developed collaboratively") +
    "\nCurrent manuscript: " + String(project.content?.manuscript ?? "").slice(0, 14000);
  if (action === "chat") {
    return base + details +
      "\n\nHelp the creator develop the premise, plot, characters, chapter outline, vocabulary, and editorial decisions. " +
      "Be collaborative and concrete. Do not write a full chapter unless explicitly requested. " +
      "When this is the first message, propose a compelling story direction and a concise chapter-by-chapter outline.";
  }
  if (action === "chapter") {
    return base + details +
      "\n\nWrite the next chapter of this graded reader in English. " +
      "Use a clear chapter heading, coherent paragraphs, and a meaningful narrative progression. " +
      "Do not repeat earlier chapters. Aim for a substantial but manageable chapter suitable for the selected CEFR level. " +
      "Return only the chapter text, with its heading.";
  }
  return base + details +
    "\n\nCreate multiple-choice reading-comprehension questions based only on the supplied manuscript chapters. " +
    "Include literal and inferential questions, exactly four alternatives A, B, C, and D, exactly one correct answer, " +
    "and a brief explanation. Keep language and cognitive demand appropriate to the CEFR level.";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Método no permitido." }, 405);

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    const token = authHeader.replace(/^Bearer\s+/i, "").trim();
    if (!token) return jsonResponse({ error: "Debes iniciar sesión para usar AI Book Studio." }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const publishableKey = getPublishableKey();
    if (!supabaseUrl || !publishableKey) {
      console.error("Falta la configuración pública de Supabase en Edge Functions.");
      return jsonResponse({ error: "El servicio no está configurado correctamente." }, 500);
    }

    const supabase = createClient(supabaseUrl, publishableKey, {
      global: { headers: { Authorization: "Bearer " + token } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: authData, error: authError } = await supabase.auth.getUser(token);
    if (authError || !authData?.user) {
      return jsonResponse({ error: "La sesión no es válida. Inicia sesión nuevamente." }, 401);
    }

    const body = await req.json();
    const projectId = String(body?.projectId ?? "");
    const action = String(body?.action ?? "");
    const message = String(body?.message ?? "").trim();
    if (!/^[0-9a-f-]{36}$/i.test(projectId)) return jsonResponse({ error: "Proyecto no válido." }, 400);
    if (!["chat", "chapter", "questions"].includes(action)) return jsonResponse({ error: "Acción no válida." }, 400);
    if (action === "chat" && (!message || message.length > 5000)) {
      return jsonResponse({ error: "Escribe un mensaje de hasta 5,000 caracteres." }, 400);
    }

    const { data: project, error: projectError } = await supabase
      .from("ai_book_projects")
      .select("*")
      .eq("id", projectId)
      .single();
    if (projectError || !project) return jsonResponse({ error: "No se encontró el proyecto o no tienes permiso para abrirlo." }, 404);

    const openAIKey = Deno.env.get("OPENAI_API_KEY");
    if (!openAIKey) return jsonResponse({ error: "Falta configurar OPENAI_API_KEY en los secretos de Supabase." }, 503);

    const content = project.content && typeof project.content === "object" ? { ...project.content } : {};
    const conversation = Array.isArray(project.conversation) ? [...project.conversation] : [];
    const model = Deno.env.get("OPENAI_MODEL") || "gpt-6.3-astra";

    let input: any;
    let textFormat: any = undefined;
    let maxOutputTokens = 2200;

    if (action === "chat") {
      input = [
        ...conversation.slice(-12).map((entry: any) => ({
          role: entry.role === "assistant" ? "assistant" : "user",
          content: String(entry.content ?? "").slice(0, 5000),
        })),
        { role: "user", content: message },
      ];
      maxOutputTokens = 1600;
    } else if (action === "chapter") {
      const chapters = Array.isArray(content.chapters) ? content.chapters : [];
      if (chapters.length >= Number(project.chapter_count)) {
        return jsonResponse({ error: "Ya se alcanzó el número de capítulos previsto para este proyecto." }, 400);
      }
      input =
        "Write chapter " + (chapters.length + 1) + " of " + project.title + ".\n\n" +
        "Existing chapters for continuity (do not repeat):\n" +
        chapters.map((chapter: any) => String(chapter.text ?? "").slice(0, 4500)).join("\n\n") +
        "\n\nContinue the story from the current manuscript and make this chapter advance the plot.";
      maxOutputTokens = 3600;
    } else {
      const chapters = Array.isArray(content.chapters) ? content.chapters : [];
      if (!chapters.length) return jsonResponse({ error: "Primero genera al menos un capítulo para crear preguntas basadas en la lectura." }, 400);
      input =
        "Generate 5 reading-comprehension questions for each existing chapter below. " +
        "Balance literal and inferential comprehension. Use distinct questions and do not introduce facts absent from the text.\n\n" +
        chapters.map((chapter: any, index: number) => "CHAPTER " + (index + 1) + "\n" + String(chapter.text ?? "").slice(0, 9000)).join("\n\n");
      textFormat = {
        format: {
          type: "json_schema",
          name: "reader_comprehension_questions",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              questions: {
                type: "array",
                items: {
                  type: "object",
                  additionalProperties: false,
                  properties: {
                    chapter: { type: "integer" },
                    type: { type: "string", enum: ["literal", "inferential"] },
                    question: { type: "string" },
                    options: {
                      type: "object",
                      additionalProperties: false,
                      properties: {
                        A: { type: "string" }, B: { type: "string" },
                        C: { type: "string" }, D: { type: "string" },
                      },
                      required: ["A", "B", "C", "D"],
                    },
                    correct: { type: "string", enum: ["A", "B", "C", "D"] },
                    explanation: { type: "string" },
                  },
                  required: ["chapter", "type", "question", "options", "correct", "explanation"],
                },
              },
            },
            required: ["questions"],
          },
        },
      };
      maxOutputTokens = 5000;
    }

    const openAIResponse = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + openAIKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        instructions: buildInstructions(action, project),
        input,
        max_output_tokens: maxOutputTokens,
        ...(textFormat ? { text: textFormat } : {}),
      }),
    });

    if (!openAIResponse.ok) {
      const providerError = await openAIResponse.text();
      console.error("OpenAI API error:", openAIResponse.status, providerError.slice(0, 1200));
      return jsonResponse({ error: "OpenAI no pudo completar la solicitud. Revisa la configuración y vuelve a intentarlo." }, 502);
    }

    const generated = await openAIResponse.json();
    const outputText = getOutputText(generated);
    if (!outputText) return jsonResponse({ error: "La IA no devolvió contenido. Inténtalo nuevamente." }, 502);

    if (action === "chat") {
      conversation.push({ role: "user", content: message, created_at: new Date().toISOString() });
      conversation.push({ role: "assistant", content: outputText, created_at: new Date().toISOString() });
      if (conversation.length > 40) conversation.splice(0, conversation.length - 40);
    } else if (action === "chapter") {
      const chapters = Array.isArray(content.chapters) ? [...content.chapters] : [];
      const chapterNumber = chapters.length + 1;
      chapters.push({ number: chapterNumber, title: "Chapter " + chapterNumber, text: outputText });
      content.chapters = chapters;
      const currentManuscript = String(content.manuscript ?? "").trim();
      content.manuscript = currentManuscript
        ? currentManuscript + "\n\n" + outputText
        : "# " + project.title + "\n\n" + outputText;
    } else {
      try {
        const parsed = JSON.parse(outputText);
        content.questions = Array.isArray(parsed.questions) ? parsed.questions : [];
      } catch (parseError) {
        console.error("Could not parse structured MCQ response:", parseError);
        return jsonResponse({ error: "La IA generó preguntas en un formato inesperado. Inténtalo nuevamente." }, 502);
      }
    }

    const { data: savedProject, error: saveError } = await supabase
      .from("ai_book_projects")
      .update({
        content,
        conversation,
        updated_at: new Date().toISOString(),
      })
      .eq("id", projectId)
      .select("*")
      .single();

    if (saveError || !savedProject) {
      console.error("Could not persist AI project:", saveError);
      return jsonResponse({ error: "La IA generó contenido, pero no se pudo guardar el proyecto. Vuelve a intentarlo." }, 500);
    }

    return jsonResponse({
      ok: true,
      action,
      text: action === "questions" ? "" : outputText,
      content: savedProject.content,
      conversation: savedProject.conversation,
      updatedAt: savedProject.updated_at,
    });
  } catch (error) {
    console.error("AI Book Studio function error:", error);
    return jsonResponse({ error: "Ocurrió un error inesperado en AI Book Studio." }, 500);
  }
});
