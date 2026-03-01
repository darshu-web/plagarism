import { createServer } from "http";
import { checkTextSchema } from "../shared/schema.js";
import multer from "multer";
import { PDFParse } from "pdf-parse";
import { ZodError } from "zod";
import { detectAIContent } from "./aiDetector.js";
import {
  calculateSimilarity,
  searchWeb,
  fetchPageContent,
  nGramSimilarity,
} from "./plagiarism.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

async function extractPdfText(fileBuffer) {
  const parser = new PDFParse({ data: fileBuffer });
  let parsed;
  try {
    parsed = await parser.getText();
  } finally {
    await parser.destroy();
  }

  return (parsed.text || "").replace(/\s+/g, " ").trim();
}

function handleRouteError(res, error, context) {
  console.error(`Error in ${context}:`, error);

  if (error instanceof ZodError) {
    const message = error.errors?.[0]?.message || "Validation failed";
    return res.status(400).json({ error: message });
  }

  return res.status(500).json({
    error: error instanceof Error ? error.message : "An unknown error occurred",
  });
}

async function runPlagiarismCheck(text) {
  const sentences = text
    .split(/[.!?]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 20);

  console.log("Split into", sentences.length, "sentences");

  const results = [];
  const limit = Math.min(sentences.length, 20);

  for (let i = 0; i < limit; i++) {
    const sentence = sentences[i];
    console.log("Checking chunk:", sentence.substring(0, 50) + "...");

    const urls = await searchWeb(sentence);
    console.log(`Found ${urls.length} URLs to check`);

    let maxSimilarity = 0;
    const matchedSources = [];

    for (const url of urls) {
      const content = await fetchPageContent(url);
      if (content && content.length > 100) {
        const cosineSim = calculateSimilarity(sentence, content);
        const ngramSim = nGramSimilarity(sentence, content, 5);

        const similarity = Math.max(cosineSim, ngramSim);

        console.log(
          `URL ${url}: cosine=${cosineSim.toFixed(2)}, ngram=${ngramSim.toFixed(
            2
          )}, max=${similarity.toFixed(2)}`
        );

        if (similarity > maxSimilarity) {
          maxSimilarity = similarity;
        }

        if (similarity > 0.15) {
          matchedSources.push({
            url,
            similarity: Math.round(similarity * 100),
          });
        }
      }
    }

    matchedSources.sort((a, b) => b.similarity - a.similarity);

    results.push({
      sentence,
      similarity: Math.round(maxSimilarity * 100),
      sources: matchedSources,
      isPlagiarized: maxSimilarity > 0.5,
    });

    await new Promise((resolve) => setTimeout(resolve, 1000));
  }

  if (results.length === 0) {
    return {
      overallScore: 0,
      plagiarismPercentage: 0,
      totalSentences: 0,
      plagiarizedSentences: 0,
      results: [],
    };
  }

  const totalSimilarity = results.reduce((sum, r) => sum + r.similarity, 0);
  const overallScore = Math.round(totalSimilarity / results.length);
  const plagiarizedCount = results.filter((r) => r.isPlagiarized).length;
  const plagiarismPercentage = Math.round(
    (plagiarizedCount / results.length) * 100
  );

  console.log("Plagiarism check complete. Overall score:", overallScore);

  return {
    overallScore,
    plagiarismPercentage,
    totalSentences: results.length,
    plagiarizedSentences: plagiarizedCount,
    results,
  };
}

export function registerRoutes(app) {
  app.post("/api/plagiarism-check", async (req, res) => {
    try {
      const { text } = checkTextSchema.parse(req.body);

      console.log("Starting plagiarism check for text length:", text.length);
      const checkResult = await runPlagiarismCheck(text);
      res.json(checkResult);
    } catch (error) {
      handleRouteError(res, error, "plagiarism check");
    }
  });

  app.post(
    "/api/plagiarism-check-pdf",
    upload.single("file"),
    async (req, res) => {
      try {
        if (!req.file) {
          return res.status(400).json({ error: "PDF file is required" });
        }

        const isPdfMime = req.file.mimetype === "application/pdf";
        const isPdfName = req.file.originalname.toLowerCase().endsWith(".pdf");
        if (!isPdfMime && !isPdfName) {
          return res.status(400).json({ error: "Only PDF files are supported" });
        }

        const extractedText = await extractPdfText(req.file.buffer);

        if (!extractedText) {
          return res.status(400).json({
            error:
              "Could not extract text from this PDF. If it is scanned/image-only, OCR is required.",
          });
        }

        const { text } = checkTextSchema.parse({ text: extractedText });

        console.log(
          "Starting plagiarism check for extracted PDF text length:",
          text.length
        );

        const checkResult = await runPlagiarismCheck(text);
        res.json({
          ...checkResult,
          extractedCharacters: text.length,
        });
      } catch (error) {
        handleRouteError(res, error, "PDF plagiarism check");
      }
    }
  );

  app.post("/api/ai-content-check", async (req, res) => {
    try {
      const text = typeof req.body?.text === "string" ? req.body.text.trim() : "";
      if (!text) {
        return res.status(400).json({ error: "Text is required for AI content check" });
      }

      const result = await detectAIContent(text);
      res.json(result);
    } catch (error) {
      handleRouteError(res, error, "AI content check");
    }
  });

  app.post("/api/ai-content-check-pdf", upload.single("file"), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: "PDF file is required" });
      }

      const isPdfMime = req.file.mimetype === "application/pdf";
      const isPdfName = req.file.originalname.toLowerCase().endsWith(".pdf");
      if (!isPdfMime && !isPdfName) {
        return res.status(400).json({ error: "Only PDF files are supported" });
      }

      const extractedText = await extractPdfText(req.file.buffer);
      const result = await detectAIContent(extractedText);
      res.json({
        ...result,
        extractedCharacters: extractedText.length,
        extractionStatus: extractedText
          ? "ok"
          : "no_text_found_possible_scanned_pdf",
      });
    } catch (error) {
      handleRouteError(res, error, "PDF AI content check");
    }
  });

  const httpServer = createServer(app);
  return httpServer;
}
