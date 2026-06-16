import express from "express";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI } from "@google/genai";
import dotenv from "dotenv";

// Load environment variables
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = 3000;

// Enable JSON parser with increased limits for larger JD input
app.use(express.json({ limit: "10mb" }));

// Initialize Gemini SDK with custom user agent for telemetry tracking
const aiKey = process.env.GEMINI_API_KEY || "";
const ai = new GoogleGenAI({
  apiKey: aiKey,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

// Load the 50 candidates from chunked JSON files
function loadAllCandidates() {
  const chunks = [
    "candidates_1_10.json",
    "candidates_11_20.json",
    "candidates_21_30.json",
    "candidates_31_40.json",
    "candidates_41_50.json",
  ];
  let allCandidates: any[] = [];
  try {
    chunks.forEach((chunk) => {
      const filePath = path.join(__dirname, "src", "data", chunk);
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, "utf-8");
        const parsed = JSON.parse(raw);
        allCandidates = allCandidates.concat(parsed);
      } else {
        console.warn(`Warning: Candidate file not found at ${filePath}`);
      }
    });
  } catch (error) {
    console.error("Error loading mock candidates:", error);
  }
  return allCandidates;
}

// Helper: Calculate overlap between candidate skills and desired skills
function evaluateSkillsScore(candidateSkills: any[], mandatory: string[], secondary: string[]) {
  if (mandatory.length === 0 && secondary.length === 0) return 100;

  const candidateSkillMap = new Map<string, string>(); // name -> proficiency
  candidateSkills.forEach((s) => {
    candidateSkillMap.set(s.name.toLowerCase().trim(), s.proficiency.toLowerCase().trim());
  });

  let mandatoryMatchedCount = 0;
  let mandatoryTotalValue = 0;

  const proficiencyWeights: Record<string, number> = {
    expert: 1.0,
    advanced: 0.85,
    intermediate: 0.6,
    beginner: 0.3,
  };

  mandatory.forEach((mSkill) => {
    const raw = mSkill.toLowerCase().trim();
    if (candidateSkillMap.has(raw)) {
      const prof = candidateSkillMap.get(raw) || "intermediate";
      const w = proficiencyWeights[prof] || 0.6;
      mandatoryTotalValue += w;
      mandatoryMatchedCount += 1;
    }
  });

  let secondaryMatchedCount = 0;
  let secondaryTotalValue = 0;
  secondary.forEach((sSkill) => {
    const raw = sSkill.toLowerCase().trim();
    if (candidateSkillMap.has(raw)) {
      const prof = candidateSkillMap.get(raw) || "intermediate";
      const w = proficiencyWeights[prof] || 0.6;
      secondaryTotalValue += w;
      secondaryMatchedCount += 1;
    }
  });

  const mandRatio = mandatory.length > 0 ? (mandatoryMatchedCount / mandatory.length) * 100 : 100;
  const mandQuality = mandatory.length > 0 ? (mandatoryTotalValue / mandatory.length) * 100 : 100;
  const secQuality = secondary.length > 0 ? (secondaryTotalValue / secondary.length) * 100 : 100;

  // Weighted blend: 70% mandatory coverage/level + 30% secondary coverage/level
  let totalScore = 0;
  if (mandatory.length > 0 && secondary.length > 0) {
    totalScore = (0.3 * mandRatio + 0.4 * mandQuality) + 0.3 * secQuality;
  } else if (mandatory.length > 0) {
    totalScore = 0.4 * mandRatio + 0.6 * mandQuality;
  } else if (secondary.length > 0) {
    totalScore = secQuality;
  } else {
    totalScore = 100;
  }

  return Math.min(100, Math.max(0, totalScore));
}

// Helper: Calculate experience score
function evaluateExperienceScore(candidate: any, jdTitle: string) {
  let score = 50; // baseline

  const years = candidate.profile.years_of_experience || 0;
  if (years >= 8) score += 25;
  else if (years >= 4) score += 18;
  else if (years >= 2) score += 10;
  else score += 3;

  // Title relevance keyword matching
  const candTitle = (candidate.profile.current_title || "").toLowerCase();
  const jdTitleLower = jdTitle.toLowerCase();

  const titleKeywordsFit = ["engineer", "developer", "marketing", "manager", "designer", "analyst", "scout", "recruiter", "operations", "support", "scrum", "product"];
  let keywordMatchCount = 0;
  titleKeywordsFit.forEach((kw) => {
    if (candTitle.includes(kw) && jdTitleLower.includes(kw)) {
      keywordMatchCount++;
    }
  });

  score += Math.min(25, keywordMatchCount * 12.5);

  // Background relevance in past titles
  let historyMatchCount = 0;
  if (candidate.career_history && Array.isArray(candidate.career_history)) {
    candidate.career_history.forEach((h: any) => {
      const pastTitle = (h.title || "").toLowerCase();
      titleKeywordsFit.forEach((kw) => {
        if (pastTitle.includes(kw) && jdTitleLower.includes(kw)) {
          historyMatchCount++;
        }
      });
    });
  }
  score += Math.min(15, historyMatchCount * 3);

  return Math.min(100, score);
}

// Helper: Calculate education score
function evaluateEducationScore(educationList: any[]) {
  if (!educationList || educationList.length === 0) return 50;
  let bestTierWeight = 50;

  educationList.forEach((edu) => {
    const tier = edu.tier || "tier_4";
    let w = 50;
    if (tier === "tier_1") w = 100;
    else if (tier === "tier_2") w = 85;
    else if (tier === "tier_3") w = 70;
    else if (tier === "tier_4") w = 55;

    // Ph.D or Masters boost
    const deg = (edu.degree || "").toLowerCase();
    if (deg.includes("ph.d") || deg.includes("phd")) {
      w += 10;
    } else if (deg.includes("m.tech") || deg.includes("m.s.") || deg.includes("m.sc") || deg.includes("mba") || deg.includes("m.e.")) {
      w += 5;
    }
    if (w > bestTierWeight) {
      bestTierWeight = w;
    }
  });

  return Math.min(100, bestTierWeight);
}

// Helper: Calculate activity score (completeness, views, github activity, connections)
function evaluateActivityScore(signals: any) {
  if (!signals) return 50;
  let score = 0;

  // Profile completeness (weighted 30%)
  const completeness = signals.profile_completeness_score || 0;
  score += completeness * 0.3;

  // Github score (weighted 30%). If -1, assume moderate/neutral baseline 40
  const github = signals.github_activity_score !== -1 ? signals.github_activity_score : 40;
  score += github * 0.3;

  // Connection count check (weighted 20%)
  const connections = signals.connection_count || 0;
  let connScore = 40;
  if (connections > 600) connScore = 100;
  else if (connections > 300) connScore = 85;
  else if (connections > 100) connScore = 70;
  else if (connections > 50) connScore = 55;
  score += connScore * 0.2;

  // Profile views, saved by recruiters, search appearances (weighted 20%)
  const views = signals.profile_views_received_30d || 0;
  const saved = signals.saved_by_recruiters_30d || 0;
  const searchResult = signals.search_appearance_30d || 0;

  let buzzScore = 50;
  if (views > 100 || saved > 10 || searchResult > 200) buzzScore = 100;
  else if (views > 50 || saved > 5 || searchResult > 100) buzzScore = 85;
  else if (views > 10 || saved > 2 || searchResult > 40) buzzScore = 70;
  score += buzzScore * 0.2;

  return Math.min(100, Math.max(0, score));
}

// Helper: Calculate engagement score (notice period, expected salary, relocation, reply rates)
function evaluateEngagementScore(signals: any) {
  if (!signals) return 50;
  let score = 0;

  // Notice period (weighted 30%) - lower is better for recruiters!
  const notice = signals.notice_period_days !== undefined ? signals.notice_period_days : 90;
  let noticeScore = 40;
  if (notice === 0) noticeScore = 100; // immediate
  else if (notice <= 30) noticeScore = 95;
  else if (notice <= 60) noticeScore = 75;
  else if (notice <= 90) noticeScore = 60;
  score += noticeScore * 0.3;

  // Location/Relocation & Preferred Work mode fit (weighted 20%)
  let mobilityScore = 70;
  if (signals.open_to_work_flag) mobilityScore += 15;
  if (signals.willing_to_relocate) mobilityScore += 15;
  score += Math.min(100, mobilityScore) * 0.2;

  // Recruiter response rate & Average response time (weighted 25%)
  const responseRate = signals.recruiter_response_rate || 0.4;
  const avgResponse = signals.avg_response_time_hours || 100;
  let respWeight = responseRate * 100;
  if (avgResponse < 24) respWeight += 15;
  else if (avgResponse < 48) respWeight += 5;
  score += Math.min(100, Math.max(20, respWeight)) * 0.25;

  // Interview completion rate & Offer acceptance (weighted 25%)
  const interviewRate = signals.interview_completion_rate || 0.5;
  const offerRate = signals.offer_acceptance_rate !== -1 ? signals.offer_acceptance_rate : 0.6;
  const finalRate = (interviewRate + offerRate) / 2;
  score += finalRate * 100 * 0.25;

  return Math.min(100, Math.max(0, score));
}

// Primary ranking and screening algorithm using hybrid matching + high-pass LLM scoring
app.post("/api/rank", async (req, res) => {
  const {
    jobDescription = "",
    mandatorySkills = [],
    secondarySkills = [],
    weightSkills = 35,
    weightExperience = 25,
    weightEducation = 10,
    weightActivity = 15,
    weightEngagement = 15,
  } = req.body;

  if (!jobDescription) {
    return res.status(400).json({ error: "Job description is required for screening." });
  }

  // Load candidate database
  const candidates = loadAllCandidates();
  if (candidates.length === 0) {
    return res.status(500).json({ error: "Candidate database failed to load or is empty." });
  }

  // Phase 1: Heavy mathematical scoring of all 50 candidates
  const processedResults = candidates.map((cand) => {
    const sScore = evaluateSkillsScore(cand.skills || [], mandatorySkills, secondarySkills);
    const expScore = evaluateExperienceScore(cand, jdTitleFromDescription(jobDescription));
    const eduScore = evaluateEducationScore(cand.education || []);
    const actScore = evaluateActivityScore(cand.redrob_signals);
    const engScore = evaluateEngagementScore(cand.redrob_signals);

    // Initial total calculated weights
    const calculatedSum =
      (sScore * weightSkills) / 100 +
      (expScore * weightExperience) / 100 +
      (eduScore * weightEducation) / 100 +
      (actScore * weightActivity) / 100 +
      (engScore * weightEngagement) / 100;

    return {
      candidate: cand,
      skillsScore: Math.round(sScore),
      experienceScore: Math.round(expScore),
      educationScore: Math.round(eduScore),
      activityScore: Math.round(actScore),
      engagementScore: Math.round(engScore),
      calculatedSum: Math.round(calculatedSum * 10) / 10,
    };
  });

  // Sort by mathematically calculated score first to identify the "Top tier candidates"
  processedResults.sort((a, b) => b.calculatedSum - a.calculatedSum);

  // Phase 2: High-Pass LLM Screening.
  // Evaluate the top candidates using server-side Gemini 3.5-flash
  // to perform deep reasoning on career descriptions, role relevance, and to generate professional matchmaking explanations.
  // We screen the top 15 candidates with Gemini to guarantee perfect precision on top matches, while maintaining robust baseline reasons for others.
  const scoredFinalList: any[] = [];

  // Prepare fallback templates for candidates who aren't in the top 15
  function getFallbackAIEvaluation(resultObj: any) {
    const cand = resultObj.candidate;
    const skillsList = cand.skills.map((s: any) => s.name).join(", ");
    let summaryText = `Candidate has ${cand.profile.years_of_experience} years of experience as a ${cand.profile.current_title}. `;
    summaryText += `Main skills include ${skillsList}. `;

    if (resultObj.calculatedSum > 70) {
      return `${summaryText}Solid background matching structural criteria with highly relevant technical experience. Good alignment of signals such as low notice period of ${cand.redrob_signals.notice_period_days} days and expected salary of ${cand.redrob_signals.expected_salary_range_inr_lpa.min}-${cand.redrob_signals.expected_salary_range_inr_lpa.max} LPA. Strongly matches target profile parameters.`;
    } else if (resultObj.calculatedSum > 50) {
      return `${summaryText}Moderate profile fit with partially overlapping skillset. Excellent potential as a backup role hire, though might require additional training or onboarding for key specialized functions. Profile completeness of ${cand.redrob_signals.profile_completeness_score}% represents standard portal engagement.`;
    } else {
      return `${summaryText}Limited overlap on core job parameters. Has distinct domain expertise than what this technical role demands. Notice period of ${cand.redrob_signals.notice_period_days} days and preferred work mode is ${cand.redrob_signals.preferred_work_mode}. Recommending alternative roles in their respective industry track.`;
    }
  }

  // Iterate and build final ranked list
  for (let i = 0; i < processedResults.length; i++) {
    const r = processedResults[i];
    let semanticScore = 75; // baseline moderate
    let aiReason = "";

    // If candidate sits in the top tier and we have a valid Gemini API Key, run dynamic LLM matching!
    if (i < 15 && aiKey) {
      try {
        const candidateSummary = `
          Name: ${r.candidate.profile.anonymized_name}
          Current Title: ${r.candidate.profile.current_title} at ${r.candidate.profile.current_company}
          Years of Experience: ${r.candidate.profile.years_of_experience}
          Headline: ${r.candidate.profile.headline}
          Summary: ${r.candidate.profile.summary}
          Top Candidate Skills: ${r.candidate.skills.map((s: any) => `${s.name} (${s.proficiency})`).join(", ")}
          Career History Highlight: ${r.candidate.career_history.slice(0, 2).map((h: any) => `${h.title} at ${h.company}: ${h.description}`).join(" | ")}
        `;

        const prompt = `
          As an expert technical recruiter, evaluate this candidate profile against the job description below.
          Compute a semantic suitability score strictly between 1 to 100 based on their actual resume text, tenure, project experience, and actual competency.
          Write a concise 2-3 sentence explanation summarizing why this candidate genuinely fits or lacks fit, citing concrete career metrics or skills, without using generic jargon (do NOT use terms like 'perfect candidate' or 'impeccable match' - keep it factual, data-driven, and brief).

          Job Description:
          "${jobDescription}"

          Candidate Profile:
          "${candidateSummary}"

          Provide the output in standard JSON as:
          {
            "semanticScore": <integer between 1 and 100>,
            "explanation": "<your 2-3 sentences here>"
          }
        `;

        const geminiRes = await ai.models.generateContent({
          model: "gemini-3.5-flash",
          contents: prompt,
          config: {
            responseMimeType: "application/json",
            temperature: 0.2,
          },
        });

        const textOutput = geminiRes.text || "{}";
        const cleanedText = textOutput.substring(textOutput.indexOf("{"), textOutput.lastIndexOf("}") + 1);
        const parsed = JSON.parse(cleanedText);
        if (parsed && typeof parsed.semanticScore === "number") {
          semanticScore = parsed.semanticScore;
          aiReason = parsed.explanation || "";
        }
      } catch (err) {
        console.error(`Gemini evaluation failed for ${r.candidate.profile.anonymized_name}:`, err);
        aiReason = getFallbackAIEvaluation(r);
        semanticScore = r.calculatedSum; // fallback
      }
    } else {
      // Fast fallback for candidates beyond high-pass threshold
      aiReason = getFallbackAIEvaluation(r);
      semanticScore = r.calculatedSum; // default
    }

    // Blend structural math scoring (75%) with Gemini's semantic evaluation (25%) on the top 15, or use math-only fallback
    const blendedTotalScore = Math.round(r.calculatedSum * 0.75 + semanticScore * 0.25);

    let status: "match" | "neutral" | "unfit" = "neutral";
    if (blendedTotalScore >= 78) status = "match";
    else if (blendedTotalScore <= 55) status = "unfit";

    scoredFinalList.push({
      candidate: r.candidate,
      rank: 0, // Assigned below after combined sorting
      matchScore: blendedTotalScore,
      scoreBreakdown: {
        experienceScore: r.experienceScore,
        skillsScore: r.skillsScore,
        educationScore: r.educationScore,
        activitySignalsScore: r.activityScore,
        engagementSignalsScore: r.engagementScore,
        semanticRelevanceScore: Math.round(semanticScore),
      },
      aiExplanation: aiReason,
      status: status,
    });
  }

  // Sort by combined matchScore
  scoredFinalList.sort((a, b) => b.matchScore - a.matchScore);

  // Assign ranks
  scoredFinalList.forEach((item, index) => {
    item.rank = index + 1;
  });

  return res.json({ results: scoredFinalList });
});

// Helper: Extract keyword titles from Description for experience evaluations
function jdTitleFromDescription(jd: string) {
  const line = jd.toLowerCase();
  if (line.includes("ml") || line.includes("machine learning") || line.includes("ai")) {
    return "Machine Learning Engineer";
  }
  if (line.includes("frontend") || line.includes("front-end")) {
    return "Frontend Engineer";
  }
  if (line.includes("full stack") || line.includes("fullstack")) {
    return "Full Stack Developer";
  }
  if (line.includes("marketing")) {
    return "Marketing Manager";
  }
  if (line.includes("devops") || line.includes("sre")) {
    return "DevOps Engineer";
  }
  if (line.includes("scrum") || line.includes("agile") || line.includes("coordinator")) {
    return "Project Coordinator";
  }
  return "Software Engineer";
}

// Generate Downloadable Candidate shortlist CSV Endpoint
app.post("/api/download-csv", (req, res) => {
  const { results = [] } = req.body;

  // Header row matching standard requested formats
  let csvContent = "Rank,Candidate ID,Name,Current Title,Current Company,Years of Experience,Notice Period (Days),Expected Salary (LPA),Match Score (%),Core Fit Status,Matching Summary\n";

  results.forEach((item: any) => {
    const cand = item.candidate;
    const cleanName = (cand.profile.anonymized_name || "").replace(/"/g, '""');
    const cleanTitle = (cand.profile.current_title || "").replace(/"/g, '""');
    const cleanCompany = (cand.profile.current_company || "").replace(/"/g, '""');
    const cleanSummary = (item.aiExplanation || "").replace(/"/g, '""').replace(/\n/g, " ");

    csvContent += `${item.rank},"${cand.candidate_id}","${cleanName}","${cleanTitle}","${cleanCompany}",${cand.profile.years_of_experience},${cand.redrob_signals.notice_period_days},${cand.redrob_signals.expected_salary_range_inr_lpa.min},${item.matchScore},"${item.status}","${cleanSummary}"\n`;
  });

  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", 'attachment; filename="redrob_ranked_shortlist.csv"');
  return res.send(csvContent);
});

// Serve candidate records on simple request
app.get("/api/candidates", (req, res) => {
  const candidates = loadAllCandidates();
  res.json({ candidates });
});

// Vite middleware integration for full-stack build support
async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`[Server] Success! Matcher backend listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
