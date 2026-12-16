import { readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { userInfo } from "node:os"
import {
  aggregateMs60RawTrace,
  scanForLocalPathsOrSecrets,
  verifyMs60SummaryMatchesRawTrace,
} from "./ms60-perf-lib.mjs"

function main() {
  const args = process.argv.slice(2)
  const tracePathArg = args[0]
  const summaryPathArg = args[1]
  const writeFlag = args.includes("--write")

  if (!tracePathArg) {
    process.stderr.write(
      "Usage: node scripts/ms60-perf-recompute.mjs <raw-trace.json> [summary.json] [--write]\n",
    )
    process.exit(2)
  }

  const tracePath = resolve(tracePathArg)
  const rawTrace = JSON.parse(readFileSync(tracePath, "utf8"))

  let username = ""
  try {
    username = userInfo().username ?? ""
  } catch {
    username = ""
  }
  const extraTerms = username.length >= 4 ? [username] : []

  const traceScan = scanForLocalPathsOrSecrets(rawTrace, extraTerms)
  if (!traceScan.clean) {
    process.stderr.write(
      `FAIL: Local path or secret leak detected in trace: ${JSON.stringify(traceScan.findings)}\n`,
    )
    process.exit(1)
  }

  const recomputed = aggregateMs60RawTrace(rawTrace)
  const summaryScan = scanForLocalPathsOrSecrets(recomputed, extraTerms)
  if (!summaryScan.clean) {
    process.stderr.write(
      `FAIL: Local path or secret leak detected in summary: ${JSON.stringify(summaryScan.findings)}\n`,
    )
    process.exit(1)
  }

  if (summaryPathArg && writeFlag) {
    writeFileSync(
      resolve(summaryPathArg),
      `${JSON.stringify(recomputed, null, 2)}\n`,
      "utf8",
    )
    process.stdout.write(
      `Wrote independently recomputed MS-60 summary to ${summaryPathArg}\n`,
    )
    return
  }

  if (summaryPathArg) {
    const existingSummary = JSON.parse(readFileSync(resolve(summaryPathArg), "utf8"))
    const check = verifyMs60SummaryMatchesRawTrace(rawTrace, existingSummary)
    if (!check.matches) {
      process.stderr.write(
        "FAIL: Recomputed MS-60 summary does NOT match existing summary JSON!\n",
      )
      process.exit(1)
    }
    process.stdout.write(
      JSON.stringify(
        {
          ok: true,
          ticket: "MS-60",
          verifiedExactMatch: true,
          zeroPathLeaks: true,
          basicStartupColdRuns: recomputed.basic.startupCold.runCount,
          standardStartupColdRuns: recomputed.standard.startupCold.runCount,
          stressShowAllVisible: recomputed.stress?.showAllObjects?.actualVisibleCount ?? 0,
          allFourPressureControlsPassed: Boolean(
            recomputed.pressureControls?.allFourPassed,
          ),
          dualHostPassed: Boolean(recomputed.dualHostConcurrency?.passed),
          studySwitchRounds: recomputed.studySwitch20Rounds.roundCount,
        },
        null,
        2,
      ) + "\n",
    )
    return
  }

  process.stdout.write(`${JSON.stringify(recomputed, null, 2)}\n`)
}

main()
