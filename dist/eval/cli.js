#!/usr/bin/env node
import { loadEnvFiles } from "../env.js";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import chalk from "chalk";
import { runEvalSuite } from "./index.js";
import { sandboxProblem } from "../sandbox.js";
loadEnvFiles();
async function main() {
    const args = process.argv.slice(2);
    const sandbox = args.includes("--sandbox");
    const why = sandbox ? sandboxProblem({ workdir: os.tmpdir() }) : null;
    if (why) {
        console.error(chalk.red(`--sandbox cannot be used here: ${why}`));
        process.exit(2);
    }
    const cost = args.find((a) => a.startsWith("--max-cost"));
    const maxCostUSD = cost ? Number(cost.split("=")[1] || NaN) : undefined;
    if (maxCostUSD !== undefined && !(Number.isFinite(maxCostUSD) && maxCostUSD >= 0)) {
        console.error(chalk.red("use --max-cost=<dollars>, for example --max-cost=1"));
        process.exit(2);
    }
    const dir = args.find((a) => !a.startsWith("--")) ?? path.resolve(process.cwd(), "test", "evals");
    if (!fs.existsSync(dir)) {
        console.error(chalk.red(`eval dir not found: ${dir}`));
        process.exit(2);
    }
    console.error(chalk.dim(`running evals from ${dir}${sandbox ? " with the sandbox on" : ""}…`));
    const report = await runEvalSuite(dir, (r, i, total) => {
        const status = r.passed ? chalk.green("✓") : chalk.red("✗");
        const cost = r.costUSD > 0 ? ` $${r.costUSD.toFixed(4)}` : "";
        const tools = r.toolsUsed.length > 0 ? `  [${r.toolsUsed.join(" ")}]` : "";
        const counter = chalk.dim(`[${i + 1}/${total}]`);
        console.log(`${counter} ${status} ${r.id}  turns=${r.turns}  ${(r.durationMs / 1000).toFixed(1)}s${cost}${chalk.dim(tools)}`);
        if (!r.passed)
            for (const f of r.failures)
                console.log(`    ${chalk.red(f)}`);
    }, { sandbox, maxCostUSD });
    if (report.results.length < report.cases) {
        console.log(chalk.yellow(`stopped by the cost limit: ${report.cases - report.results.length} case(s) not run`));
    }
    const summary = `${report.passed}/${report.cases} passed`;
    const out = report.passed === report.cases ? chalk.green(summary) : chalk.red(summary);
    console.log(`\n${out}  total cost: $${report.totalCostUSD.toFixed(4)}`);
    fs.writeFileSync(path.join(dir, "..", "eval-report.json"), JSON.stringify(report, null, 2));
    process.exit(report.passed === report.cases ? 0 : 1);
}
main().catch((e) => {
    console.error(chalk.red(e?.stack ?? e?.message ?? String(e)));
    process.exit(1);
});
//# sourceMappingURL=cli.js.map