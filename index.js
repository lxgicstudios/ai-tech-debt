#!/usr/bin/env node

const { program } = require('commander');
const chalk = require('chalk');
const ora = require('ora');
const { glob } = require('glob');
const fs = require('fs');
const path = require('path');
const OpenAI = require('openai');

program
  .name('ai-tech-debt')
  .description('Scan your codebase for technical debt and get an AI-powered debt score')
  .version('1.0.0')
  .option('-d, --dir <path>', 'Directory to scan', '.')
  .option('-e, --extensions <ext>', 'File extensions to scan', 'js,ts,jsx,tsx')
  .option('--no-ai', 'Skip AI analysis, just show raw metrics')
  .option('-o, --output <file>', 'Output report to file')
  .parse(process.argv);

const opts = program.opts();

const DEBT_PATTERNS = [
  { pattern: /\/\/\s*TODO/gi, type: 'TODO', severity: 'low', points: 1 },
  { pattern: /\/\/\s*FIXME/gi, type: 'FIXME', severity: 'medium', points: 3 },
  { pattern: /\/\/\s*HACK/gi, type: 'HACK', severity: 'high', points: 5 },
  { pattern: /\/\/\s*XXX/gi, type: 'XXX', severity: 'high', points: 5 },
  { pattern: /\/\/\s*BUG/gi, type: 'BUG', severity: 'critical', points: 8 },
  { pattern: /\/\/\s*TEMP/gi, type: 'TEMP', severity: 'medium', points: 3 },
  { pattern: /\/\/\s*DEPRECATED/gi, type: 'DEPRECATED', severity: 'medium', points: 3 },
  { pattern: /eslint-disable/gi, type: 'ESLINT_DISABLE', severity: 'low', points: 2 },
  { pattern: /@ts-ignore/gi, type: 'TS_IGNORE', severity: 'medium', points: 3 },
  { pattern: /@ts-nocheck/gi, type: 'TS_NOCHECK', severity: 'high', points: 5 },
  { pattern: /any(?:\s*[;,\)]|\s*=)/g, type: 'ANY_TYPE', severity: 'low', points: 1 },
  { pattern: /console\.(log|debug|info)\(/gi, type: 'CONSOLE_LOG', severity: 'low', points: 1 },
];

const COMPLEXITY_THRESHOLDS = {
  linesPerFile: { warn: 300, critical: 500 },
  functionsPerFile: { warn: 15, critical: 25 },
  nestedDepth: { warn: 4, critical: 6 },
};

async function scanFiles() {
  const extensions = opts.extensions.split(',').map(e => e.trim());
  const patterns = extensions.map(ext => `${opts.dir}/**/*.${ext}`);
  
  const files = await glob(patterns, {
    ignore: ['**/node_modules/**', '**/dist/**', '**/build/**', '**/.git/**', '**/coverage/**'],
  });
  
  return files;
}

function analyzeFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split('\n');
  const findings = [];
  
  // Check for debt patterns
  DEBT_PATTERNS.forEach(({ pattern, type, severity, points }) => {
    const matches = content.match(pattern);
    if (matches) {
      matches.forEach(() => {
        findings.push({ type, severity, points, file: filePath });
      });
    }
  });
  
  // Check file length
  if (lines.length > COMPLEXITY_THRESHOLDS.linesPerFile.critical) {
    findings.push({ type: 'LARGE_FILE', severity: 'high', points: 5, file: filePath, detail: `${lines.length} lines` });
  } else if (lines.length > COMPLEXITY_THRESHOLDS.linesPerFile.warn) {
    findings.push({ type: 'LARGE_FILE', severity: 'medium', points: 3, file: filePath, detail: `${lines.length} lines` });
  }
  
  // Check function count (rough estimate)
  const functionMatches = content.match(/function\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?\(/g);
  const functionCount = functionMatches ? functionMatches.length : 0;
  if (functionCount > COMPLEXITY_THRESHOLDS.functionsPerFile.critical) {
    findings.push({ type: 'MANY_FUNCTIONS', severity: 'high', points: 4, file: filePath, detail: `${functionCount} functions` });
  }
  
  // Check nesting depth
  let maxDepth = 0;
  let currentDepth = 0;
  for (const char of content) {
    if (char === '{') {
      currentDepth++;
      maxDepth = Math.max(maxDepth, currentDepth);
    } else if (char === '}') {
      currentDepth--;
    }
  }
  if (maxDepth > COMPLEXITY_THRESHOLDS.nestedDepth.critical) {
    findings.push({ type: 'DEEP_NESTING', severity: 'high', points: 4, file: filePath, detail: `depth ${maxDepth}` });
  } else if (maxDepth > COMPLEXITY_THRESHOLDS.nestedDepth.warn) {
    findings.push({ type: 'DEEP_NESTING', severity: 'medium', points: 2, file: filePath, detail: `depth ${maxDepth}` });
  }
  
  return { findings, lines: lines.length };
}

function calculateScore(totalPoints, fileCount) {
  // Score from 0-100, where 100 is perfect (no debt)
  const maxExpectedDebt = fileCount * 10; // Assume 10 points per file is "normal"
  const score = Math.max(0, Math.min(100, 100 - (totalPoints / maxExpectedDebt) * 100));
  return Math.round(score);
}

function getGrade(score) {
  if (score >= 90) return { grade: 'A', color: 'green', emoji: '🌟' };
  if (score >= 80) return { grade: 'B', color: 'green', emoji: '✅' };
  if (score >= 70) return { grade: 'C', color: 'yellow', emoji: '⚠️' };
  if (score >= 60) return { grade: 'D', color: 'yellow', emoji: '🔶' };
  return { grade: 'F', color: 'red', emoji: '🚨' };
}

async function getAIAnalysis(findings, fileCount, totalLines, score) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    return null;
  }
  
  const openai = new OpenAI({ apiKey });
  
  const summary = {};
  findings.forEach(f => {
    summary[f.type] = (summary[f.type] || 0) + 1;
  });
  
  const prompt = `Analyze this technical debt report for a codebase:

Files scanned: ${fileCount}
Total lines: ${totalLines}
Debt score: ${score}/100

Findings by type:
${Object.entries(summary).map(([type, count]) => `- ${type}: ${count}`).join('\n')}

Top affected files:
${[...new Set(findings.slice(0, 10).map(f => f.file))].join('\n')}

Provide a brief analysis (3-4 sentences) covering:
1. Overall health assessment
2. The most critical issue to address first
3. One specific actionable recommendation

Keep it practical and direct.`;

  try {
    const response = await openai.chat.completions.create({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 300,
    });
    return response.choices[0].message.content;
  } catch (err) {
    return null;
  }
}

async function main() {
  console.log(chalk.bold('\n🔍 AI Tech Debt Scanner\n'));
  
  const spinner = ora('Scanning files...').start();
  
  const files = await scanFiles();
  spinner.text = `Analyzing ${files.length} files...`;
  
  const allFindings = [];
  let totalLines = 0;
  
  for (const file of files) {
    try {
      const result = analyzeFile(file);
      allFindings.push(...result.findings);
      totalLines += result.lines;
    } catch (err) {
      // Skip unreadable files
    }
  }
  
  spinner.succeed(`Scanned ${files.length} files (${totalLines.toLocaleString()} lines)`);
  
  // Calculate totals
  const totalPoints = allFindings.reduce((sum, f) => sum + f.points, 0);
  const score = calculateScore(totalPoints, files.length);
  const { grade, color, emoji } = getGrade(score);
  
  // Group by type
  const byType = {};
  allFindings.forEach(f => {
    if (!byType[f.type]) byType[f.type] = [];
    byType[f.type].push(f);
  });
  
  // Display results
  console.log(chalk.bold('\n📊 Technical Debt Report\n'));
  console.log(chalk.bold('Score: ') + chalk[color].bold(`${score}/100 (${grade}) ${emoji}`));
  console.log(chalk.gray(`Total debt points: ${totalPoints}\n`));
  
  console.log(chalk.bold('Findings by Type:\n'));
  
  const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 };
  const sortedTypes = Object.entries(byType).sort((a, b) => {
    const sevA = severityOrder[a[1][0].severity];
    const sevB = severityOrder[b[1][0].severity];
    return sevA - sevB;
  });
  
  sortedTypes.forEach(([type, items]) => {
    const severity = items[0].severity;
    const severityColors = {
      critical: 'red',
      high: 'redBright',
      medium: 'yellow',
      low: 'gray',
    };
    const icon = {
      critical: '🚨',
      high: '🔴',
      medium: '🟡',
      low: '⚪',
    };
    
    console.log(
      `${icon[severity]} ${chalk[severityColors[severity]](type.padEnd(20))} ${chalk.bold(items.length.toString().padStart(4))} occurrences`
    );
  });
  
  // Top offending files
  const byFile = {};
  allFindings.forEach(f => {
    if (!byFile[f.file]) byFile[f.file] = { points: 0, count: 0 };
    byFile[f.file].points += f.points;
    byFile[f.file].count++;
  });
  
  const topFiles = Object.entries(byFile)
    .sort((a, b) => b[1].points - a[1].points)
    .slice(0, 5);
  
  if (topFiles.length > 0) {
    console.log(chalk.bold('\n🎯 Top Files to Address:\n'));
    topFiles.forEach(([file, { points, count }], i) => {
      const relPath = path.relative(opts.dir, file);
      console.log(`${i + 1}. ${chalk.cyan(relPath)} - ${points} points (${count} issues)`);
    });
  }
  
  // AI Analysis
  if (opts.ai && allFindings.length > 0) {
    const aiSpinner = ora('Getting AI analysis...').start();
    const analysis = await getAIAnalysis(allFindings, files.length, totalLines, score);
    if (analysis) {
      aiSpinner.succeed('AI Analysis');
      console.log(chalk.gray('\n' + analysis));
    } else {
      aiSpinner.warn('Set OPENAI_API_KEY for AI-powered recommendations');
    }
  }
  
  // Output to file
  if (opts.output) {
    const report = {
      timestamp: new Date().toISOString(),
      score,
      grade,
      totalPoints,
      filesScanned: files.length,
      totalLines,
      findingsByType: byType,
      topFiles,
    };
    fs.writeFileSync(opts.output, JSON.stringify(report, null, 2));
    console.log(chalk.green(`\n✅ Report saved to ${opts.output}`));
  }
  
  console.log('');
}

main().catch(err => {
  console.error(chalk.red('Error:'), err.message);
  process.exit(1);
});
