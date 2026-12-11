let response = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) response += chunk;

try {
  const subscription = JSON.parse(response);
  const used = subscription?.character_count;
  const limit = subscription?.character_limit;
  const tier = subscription?.tier;

  if (!Number.isSafeInteger(used) || used < 0 ||
      !Number.isSafeInteger(limit) || limit < 0 ||
      typeof tier !== "string") {
    throw new Error("missing subscription fields");
  }

  const number = new Intl.NumberFormat("ja-JP").format;
  const remaining = Math.max(0, limit - used);
  const resetUnix = subscription.next_character_count_reset_unix;
  let reset = "不明";
  if (typeof resetUnix === "number" && Number.isFinite(resetUnix)) {
    const resetDate = new Date(resetUnix * 1000);
    if (!Number.isNaN(resetDate.valueOf())) {
      reset = `${new Intl.DateTimeFormat("ja-JP", {
        timeZone: "Asia/Tokyo",
        dateStyle: "medium",
        timeStyle: "short",
      }).format(resetDate)} JST`;
    }
  }

  process.stdout.write([
    `プラン: ${tier}`,
    `使用済みクレジット: ${number(used)}`,
    `月間上限: ${number(limit)}`,
    `残クレジット: ${number(remaining)}`,
    `次回リセット: ${reset}`,
  ].join("\n") + "\n");
} catch {
  process.stderr.write("ElevenLabsの利用状況を読み取れませんでした。API応答を確認してください。\n");
  process.exitCode = 1;
}
