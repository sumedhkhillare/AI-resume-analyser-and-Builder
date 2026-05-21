const path = require("path");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const pdfParse = require("pdf-parse");
const mammoth = require("mammoth");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();

const PORT = process.env.PORT || 8000;

app.use(
  cors({
    origin: ["http://localhost:3000", "http://127.0.0.1:3000"],
    methods: ["GET", "POST", "DELETE"],
    allowedHeaders: ["Content-Type", "Authorization"],
  })
);

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

console.log("========================================");
console.log("ResumeIQ Backend Starting...");
console.log("PORT:", PORT);
console.log("Gemini Key Loaded:", process.env.GEMINI_API_KEY ? "YES" : "NO");
console.log("MongoDB URI Loaded:", process.env.MONGO_URI ? "YES" : "NO");
console.log("JWT Secret Loaded:", process.env.JWT_SECRET ? "YES" : "NO");
console.log("========================================");

if (!process.env.GEMINI_API_KEY) {
  console.warn("WARNING: GEMINI_API_KEY is missing.");
}

if (!process.env.MONGO_URI) {
  console.warn("WARNING: MONGO_URI is missing.");
}

if (!process.env.JWT_SECRET) {
  console.warn("WARNING: JWT_SECRET is missing.");
}

/* =========================
   MONGODB CONNECTION
========================= */

mongoose
  .connect(process.env.MONGO_URI)
  .then(() => {
    console.log("MongoDB connected successfully.");
  })
  .catch((error) => {
    console.error("MongoDB connection error:", error.message);
  });

/* =========================
   USER MODEL
========================= */

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      minlength: 2,
    },

    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    password: {
      type: String,
      required: true,
      minlength: 6,
    },
  },
  {
    timestamps: true,
  }
);

const User = mongoose.model("User", userSchema);

/* =========================
   ANALYSIS MODEL
========================= */

const analysisSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },

    fileName: {
      type: String,
      required: true,
    },

    atsScore: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },

    analysis: {
      type: String,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

const Analysis = mongoose.model("Analysis", analysisSchema);

/* =========================
   GEMINI SETUP
========================= */

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");

const model = genAI.getGenerativeModel({
  model: "gemini-1.5-flash",
});

/* =========================
   UPLOAD SETUP
========================= */

const uploadDir = path.join(__dirname, "uploads");

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir);
}

const allowedMimeTypes = [
  "application/pdf",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },

  filename: function (req, file, cb) {
    const safeOriginalName = file.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_");
    const uniqueName = Date.now() + "-" + safeOriginalName;
    cb(null, uniqueName);
  },
});

const fileFilter = function (req, file, cb) {
  if (allowedMimeTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error("Only PDF and DOCX files are allowed."), false);
  }
};

const upload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: {
    fileSize: 5 * 1024 * 1024,
  },
});

/* =========================
   HELPER FUNCTIONS
========================= */

function createToken(user) {
  return jwt.sign(
    {
      id: user._id,
      email: user.email,
      name: user.name,
    },
    process.env.JWT_SECRET || "resumeiq_secret_key_123",
    {
      expiresIn: "7d",
    }
  );
}

function authMiddleware(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        error: "Unauthorized.",
        details: "Login required.",
      });
    }

    const token = authHeader.split(" ")[1];

    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET || "resumeiq_secret_key_123"
    );

    req.user = decoded;
    next();
  } catch (error) {
    return res.status(401).json({
      success: false,
      error: "Invalid or expired token.",
      details: "Please login again.",
    });
  }
}

function cleanText(text) {
  if (!text) return "";

  return text
    .replace(/\r/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function extractAtsScoreFromText(text) {
  if (!text) return null;

  const patterns = [
    /ATS Score\s*[:\-]?\s*(\d{1,3})/i,
    /ATS\s*Score\s*[:\-]?\s*(\d{1,3})\s*\/\s*100/i,
    /Score\s*[:\-]?\s*(\d{1,3})\s*\/\s*100/i,
    /(\d{1,3})\s*\/\s*100/i,
  ];

  for (const pattern of patterns) {
    const match = text.match(pattern);

    if (match && match[1]) {
      const score = Number(match[1]);

      if (score >= 0 && score <= 100) {
        return score;
      }
    }
  }

  return null;
}

async function extractTextFromResume(filePath, originalName) {
  const fileExtension = path.extname(originalName).toLowerCase();

  if (fileExtension === ".pdf") {
    const dataBuffer = fs.readFileSync(filePath);
    const pdfData = await pdfParse(dataBuffer);
    return cleanText(pdfData.text);
  }

  if (fileExtension === ".docx") {
    const result = await mammoth.extractRawText({ path: filePath });
    return cleanText(result.value);
  }

  throw new Error("Unsupported file format. Please upload PDF or DOCX.");
}

function buildResumeAnalysisPrompt(resumeText) {
  return `
You are an expert ATS resume analyzer, technical recruiter, and career coach.

Analyze the resume given below deeply and professionally.

Your response must be practical, detailed, structured, and useful for a student or fresher applying for internships, placements, software developer roles, full-stack roles, AI/ML roles, or data roles.

IMPORTANT:
- Give a realistic ATS Score out of 100.
- Do not give random praise.
- Be specific.
- Mention missing skills.
- Mention weak sections.
- Mention exactly what should be improved.
- Suggest better keywords.
- Suggest better project descriptions.
- Give a final action plan.

Use this exact format:

ATS Score: __/100

1. Resume Summary
Write a short summary of the resume quality and overall impression.

2. Strengths
Mention the strongest parts of the resume.

3. Weaknesses
Mention weak points that can reduce selection chances.

4. ATS Compatibility
Explain whether the resume is ATS-friendly or not. Mention formatting, headings, keywords, readability, and structure.

5. Missing Keywords
List important missing keywords based on software, full-stack, AI/ML, data, and fresher roles.

6. Skills Improvement
Mention which technical skills should be added or improved.

7. Project Improvement Suggestions
Explain how the projects should be rewritten. Suggest what details to add such as tech stack, features, database, APIs, deployment, authentication, metrics, and impact.

8. Experience / Internship Improvement
If experience is weak or missing, suggest how to improve this section.

9. Education Section Feedback
Review the education section and suggest improvements.

10. Formatting Feedback
Give feedback on spacing, bullet points, section order, readability, length, and professional style.

11. Grammar and Language Feedback
Mention if the resume needs stronger action verbs or professional wording.

12. Role-Specific Suggestions
Give suggestions for:
- Software Developer roles
- Full Stack Developer roles
- AI/ML roles
- Data Analyst roles

13. Keywords to Add
Give a clean list of keywords that can be added to the resume.

14. Better Resume Bullet Examples
Rewrite 5 example resume bullet points in a stronger professional way.

15. Final Recommendation
Give a final clear recommendation and next steps.

Resume Text:
${resumeText}
`;
}

function buildImproveResumePrompt(resumeData) {
  return `
You are an expert resume writer and ATS optimization specialist.

Improve the following resume content professionally.

Rules:
- Make the language professional.
- Improve grammar.
- Use stronger action verbs.
- Make it ATS friendly.
- Keep it suitable for students/freshers.
- Do not invent fake companies.
- Do not invent fake work experience.
- Improve only the content that is already provided.
- If a field is empty, keep it empty.
- Return the result as valid JSON only.
- Do not add markdown.
- Do not add explanation outside JSON.

Return JSON in this exact format:

{
  "name": "",
  "email": "",
  "phone": "",
  "location": "",
  "linkedin": "",
  "github": "",
  "objective": "",
  "education": "",
  "skills": "",
  "projects": "",
  "experience": "",
  "certifications": "",
  "achievements": ""
}

Resume Data:
${JSON.stringify(resumeData, null, 2)}
`;
}

function safeJsonParseFromGemini(text) {
  if (!text) {
    throw new Error("Empty Gemini response.");
  }

  let cleaned = text
    .replace(/```json/g, "")
    .replace(/```/g, "")
    .trim();

  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");

  if (firstBrace !== -1 && lastBrace !== -1) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  return JSON.parse(cleaned);
}

/* =========================
   BASIC ROUTES
========================= */

app.get("/", (req, res) => {
  res.status(200).json({
    success: true,
    message: "ResumeIQ Backend with Gemini is running.",
    port: PORT,
    routes: {
      health: "/health",
      signup: "/auth/signup",
      login: "/auth/login",
      me: "/auth/me",
      analyze: "/analyze",
      improveResume: "/improve-resume",
      history: "/history",
    },
  });
});

app.get("/health", (req, res) => {
  res.status(200).json({
    success: true,
    server: "running",
    port: PORT,
    geminiKeyLoaded: process.env.GEMINI_API_KEY ? true : false,
    mongoUriLoaded: process.env.MONGO_URI ? true : false,
    jwtSecretLoaded: process.env.JWT_SECRET ? true : false,
    timestamp: new Date().toISOString(),
  });
});

/* =========================
   AUTH ROUTES
========================= */

app.post("/auth/signup", async (req, res) => {
  try {
    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        error: "All fields are required.",
      });
    }

    if (name.trim().length < 2) {
      return res.status(400).json({
        success: false,
        error: "Name must be at least 2 characters.",
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        error: "Password must be at least 6 characters.",
      });
    }

    const existingUser = await User.findOne({ email: email.toLowerCase() });

    if (existingUser) {
      return res.status(400).json({
        success: false,
        error: "User already exists with this email.",
      });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await User.create({
      name: name.trim(),
      email: email.toLowerCase(),
      password: hashedPassword,
    });

    const token = createToken(user);

    return res.status(201).json({
      success: true,
      message: "Account created successfully.",
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Signup Error:", error);

    return res.status(500).json({
      success: false,
      error: "Server error during signup.",
      details: error.message,
    });
  }
});

app.post("/auth/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        error: "Email and password are required.",
      });
    }

    const user = await User.findOne({ email: email.toLowerCase() });

    if (!user) {
      return res.status(401).json({
        success: false,
        error: "Invalid email or password.",
      });
    }

    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      return res.status(401).json({
        success: false,
        error: "Invalid email or password.",
      });
    }

    const token = createToken(user);

    return res.status(200).json({
      success: true,
      message: "Login successful.",
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
      },
    });
  } catch (error) {
    console.error("Login Error:", error);

    return res.status(500).json({
      success: false,
      error: "Server error during login.",
      details: error.message,
    });
  }
});

app.get("/auth/me", authMiddleware, async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("-password");

    if (!user) {
      return res.status(404).json({
        success: false,
        error: "User not found.",
      });
    }

    return res.status(200).json({
      success: true,
      user,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Server error.",
      details: error.message,
    });
  }
});

/* =========================
   ANALYZE RESUME ROUTE
========================= */

app.post("/analyze", authMiddleware, upload.single("resume"), async (req, res) => {
  let uploadedFilePath = null;

  try {
    console.log("====================================");
    console.log("Analyze route called");
    console.log("User:", req.user);
    console.log("File:", req.file);
    console.log("Gemini key exists:", process.env.GEMINI_API_KEY ? "YES" : "NO");
    console.log("====================================");

    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        success: false,
        error: "Gemini API key missing.",
        details:
          "Add GEMINI_API_KEY inside server/.env file and restart backend.",
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        error: "No resume file uploaded.",
        details: "Please upload a PDF or DOCX file.",
      });
    }

    uploadedFilePath = req.file.path;

    if (!fs.existsSync(uploadedFilePath)) {
      return res.status(500).json({
        success: false,
        error: "Uploaded file not found on server.",
        details: uploadedFilePath,
      });
    }

    const fileExtension = path.extname(req.file.originalname).toLowerCase();

    if (![".pdf", ".docx"].includes(fileExtension)) {
      return res.status(400).json({
        success: false,
        error: "Unsupported file format.",
        details: "Only PDF and DOCX files are supported.",
      });
    }

    let resumeText = "";

    try {
      resumeText = await extractTextFromResume(
        uploadedFilePath,
        req.file.originalname
      );
    } catch (extractError) {
      console.error("Text extraction failed:", extractError);

      return res.status(500).json({
        success: false,
        error: "Could not extract text from resume.",
        details:
          "Your PDF may be scanned/image-based or unreadable. Try uploading a DOCX resume or a text-based PDF.",
        actualError: extractError.message,
      });
    }

    console.log("Extracted resume text length:", resumeText.length);

    if (!resumeText || resumeText.length < 20) {
      return res.status(400).json({
        success: false,
        error: "Resume text is too short or unreadable.",
        details:
          "Please upload a proper text-based PDF or DOCX resume. Scanned PDFs may not work.",
      });
    }

    const prompt = buildResumeAnalysisPrompt(resumeText);

    let analysis = "";

    try {
      const geminiResult = await model.generateContent(prompt);
      const geminiResponse = await geminiResult.response;
      analysis = geminiResponse.text();
    } catch (geminiError) {
      console.error("Gemini API failed:", geminiError);

      return res.status(500).json({
        success: false,
        error: "Gemini API failed.",
        details:
          "Check your Gemini API key, internet connection, API quota, or model access.",
        actualError: geminiError.message,
      });
    }

    if (!analysis || analysis.trim().length < 10) {
      return res.status(500).json({
        success: false,
        error: "Gemini returned empty analysis.",
        details: "Please try again.",
      });
    }

    const atsScore = extractAtsScoreFromText(analysis);

    try {
      await Analysis.create({
        userId: req.user.id,
        fileName: req.file.originalname,
        atsScore: atsScore || "N/A",
        analysis,
      });
    } catch (dbError) {
      console.error("Saving analysis failed:", dbError);

      return res.status(500).json({
        success: false,
        error: "Analysis generated but could not be saved.",
        details: dbError.message,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Resume analyzed successfully.",
      fileName: req.file.originalname,
      fileSize: req.file.size,
      atsScore,
      analysis,
    });
  } catch (error) {
    console.error("Analyze Error:", error);

    return res.status(500).json({
      success: false,
      error: "Server error while analyzing resume.",
      details: error.message,
      stack: error.stack,
    });
  } finally {
    if (uploadedFilePath && fs.existsSync(uploadedFilePath)) {
      try {
        fs.unlinkSync(uploadedFilePath);
      } catch (deleteError) {
        console.error("File delete error:", deleteError.message);
      }
    }
  }
});

/* =========================
   IMPROVE RESUME ROUTE
========================= */

app.post("/improve-resume", authMiddleware, async (req, res) => {
  try {
    if (!process.env.GEMINI_API_KEY) {
      return res.status(500).json({
        success: false,
        error: "Gemini API key missing.",
        details:
          "Add GEMINI_API_KEY inside server/.env file and restart backend.",
      });
    }

    const { resumeData } = req.body;

    if (!resumeData) {
      return res.status(400).json({
        success: false,
        error: "Resume data missing.",
      });
    }

    const hasData = Object.values(resumeData).some(
      (value) => typeof value === "string" && value.trim() !== ""
    );

    if (!hasData) {
      return res.status(400).json({
        success: false,
        error: "Please fill some resume details before using AI improvement.",
      });
    }

    const prompt = buildImproveResumePrompt(resumeData);

    const geminiResult = await model.generateContent(prompt);
    const geminiResponse = await geminiResult.response;
    const text = geminiResponse.text();

    let improvedData;

    try {
      improvedData = safeJsonParseFromGemini(text);
    } catch (parseError) {
      console.error("Gemini JSON Parse Error:", parseError.message);
      console.error("Gemini Raw Response:", text);

      return res.status(500).json({
        success: false,
        error: "Could not parse Gemini response.",
        details:
          "Gemini returned an invalid format. Please try again after changing some text.",
      });
    }

    const finalData = {
      name: improvedData.name || "",
      email: improvedData.email || "",
      phone: improvedData.phone || "",
      location: improvedData.location || "",
      linkedin: improvedData.linkedin || "",
      github: improvedData.github || "",
      objective: improvedData.objective || "",
      education: improvedData.education || "",
      skills: improvedData.skills || "",
      projects: improvedData.projects || "",
      experience: improvedData.experience || "",
      certifications: improvedData.certifications || "",
      achievements: improvedData.achievements || "",
    };

    return res.status(200).json({
      success: true,
      message: "Resume content improved successfully.",
      improvedData: finalData,
    });
  } catch (error) {
    console.error("Improve Resume Error:", error);

    return res.status(500).json({
      success: false,
      error: "Server error while improving resume.",
      details: error.message,
    });
  }
});

/* =========================
   HISTORY ROUTES
========================= */

app.get("/history", authMiddleware, async (req, res) => {
  try {
    const history = await Analysis.find({ userId: req.user.id })
      .sort({ createdAt: -1 })
      .limit(10);

    return res.status(200).json({
      success: true,
      history,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Could not fetch history.",
      details: error.message,
    });
  }
});

app.delete("/history", authMiddleware, async (req, res) => {
  try {
    await Analysis.deleteMany({ userId: req.user.id });

    return res.status(200).json({
      success: true,
      message: "History cleared successfully.",
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: "Could not clear history.",
      details: error.message,
    });
  }
});

/* =========================
   GLOBAL ERROR HANDLER
========================= */

app.use((error, req, res, next) => {
  console.error("Global Error:", error);

  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        success: false,
        error: "File too large.",
        details: "Maximum allowed file size is 5MB.",
      });
    }

    return res.status(400).json({
      success: false,
      error: "File upload error.",
      details: error.message,
    });
  }

  if (
    error.message &&
    error.message.toLowerCase().includes("only pdf and docx")
  ) {
    return res.status(400).json({
      success: false,
      error: "Invalid file type.",
      details: "Only PDF and DOCX files are allowed.",
    });
  }

  return res.status(500).json({
    success: false,
    error: "Internal server error.",
    details: error.message,
  });
});

/* =========================
   404 ROUTE
========================= */

app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "Route not found.",
    details: `Cannot ${req.method} ${req.originalUrl}`,
  });
});

/* =========================
   START SERVER
========================= */

app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});