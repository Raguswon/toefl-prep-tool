# 離線出題說明（給 Muse）

這個 App 不再在線上出題。題目由你（Muse）離線寫好，交給 Ryan 用指令檢查、加進題庫。
這份說明講你要寫什麼、寫成什麼格式、怎麼自己檢查。這個 repo 是開源的，下面提到的檔案你都可以直接讀。

## 分工

| 步驟 | 誰做 |
|---|---|
| 寫整組題目的 JSON（本文件） | **你** |
| 檢查草稿、加進題庫 | `scripts/offline-add-set.ts`（Ryan 執行，你也可以先自己跑 `--check`） |
| 聽力、口說的音檔 | 你，照 `data/outbox/<setId>/manifest.json`（欄位和語速範圍都在裡面，格式同之前給你的 TTS 規格） |
| 音檔檢查和發布 | `scripts/offline-tts.ts`（Ryan 執行） |

**這一版支援：寫作（writing）、聽力（listening）、口說（speaking）。閱讀（reading）還不支援，請先不要寫。**

## 先讀這些（依序）

1. `CLAUDE.md`、`CONTEXT.md`：App 的規則和專有名詞，題目要符合。
2. 該題型的規格：
   - 口說：`.claude/skills/toefl-speaking/SKILL.md` 的「Generation procedure」，和 `references/generation-guide.md`
   - 聽力：`.claude/skills/toefl-listening/SKILL.md`，和 `references/generation-guide.md`（一組聽力有三個模組，共五種子任務，一份草稿要全部寫完）
   - 寫作：`.claude/skills/toefl-writing/SKILL.md`，和 `references/generation-guide.md`
3. 草稿的格式（用程式驗證的 schema，就是 App 自己出題時用的那份）：
   - 口說 `SpeakingGenerationInputSchema`：`shared/src/schemas/speaking.ts`
   - 聽力 `ListeningGenerationInputSchema`：`shared/src/schemas/listening.ts`
   - 寫作 `WritingGenerationInputSchema`：`shared/src/schemas/writing.ts`
4. 範例：`data/question-sets/<speaking|listening|writing>/` 裡每個檔案都是一組已經發布的題目，照它們的結構寫，內容不要重複。

## 草稿格式

一組題一個 JSON 檔，頂層要有 `"kind": "speaking"`（或 `"listening"`、`"writing"`），其他欄位照上面的 schema。

- **不用寫**（程式會自動補或換掉）：`id`、`source`、`createdAt`、`generationPlan`、`advisoryNotes`、`audioProfile`，以及聽力和口說的 `audio`（留空字串 `""` 即可）。
- **寫作** 的 Build a Sentence 每題都要有 `frame`（沒有框架時寫 `null`），不能省略。
- **聽力** 每位講者要有 `id`、`role`、`gender`（`male` 或 `female`），`voice`、`provider`、`accent` 隨便填，程式會重新指派。一場對話要一男一女。
- 每題的 `explanationZh` 是繁體中文解析，不能直接寫「選項 A」「第二個選項」這種位置說法，要講選項的內容。
- 題目的 `id` 只能用英數字、底線、連字號，會變成音檔檔名，同一組裡不能重複（不分大小寫）。口說不能用 `briefing`、`int-intro`、`audio-manifest`。

## 會被檢查的硬規則（不符合就不收）

- **Schema：** 欄位型別、數量要全部對（例如口說剛好 7 句 Listen and Repeat、4 題訪談；寫作 Build a Sentence 剛好 10 題）。
- **題目 id：** 不重複、檔名安全。
- **聽力：** Upper Module 要比 Lower Module 難；內容檢查（`listeningContentViolations`，例如解析長度、解析要有繁體中文、不能用位置說選項）；每段文字稿要能轉成音檔（字數、講者名稱、不能有像 `Style:` 開頭的行）。
- **口說：** Listen and Repeat 每句的字數上限依序是 9、10、12、13、13、15、16 字，且每句的語音長度不能超過 5 秒（依該題的語速範圍換算，第 3 題最多約 13 字）；超過會列為警告，請改短。
- **寫作：** Build a Sentence 的空格數、tile 數、答案必須由 tile 組成，詳見 `server/src/services/buildASentenceConformance.ts`。

## 寫給 TTS 的文字稿要注意

文字稿會直接交給語音合成，所以：
- 數字、縮寫寫成唸出來的樣子（`two thousand twenty-six`、`Professor Lee`、不要 `Prof. Lee`）。
- 對話每行用 `Name:` 開頭，名字用角色名稱，一組裡同一角色名稱要一致。
- 不要放括號舞台指示、表情、音效描述。

## 自己檢查（建議）

草稿存成檔案後（例如 `drafts/listening-01.json`）：

```
npx tsx --env-file=.env scripts/offline-add-set.ts drafts/listening-01.json
```

- 沒有 `--publish`，只檢查，不會寫任何東西。
- `FAIL` 開頭的是一定要修的問題；`note` 開頭的是建議修的警告。
- 全部通過才交給 Ryan。Ryan 會加 `--publish`：
  - 寫作：直接加進題庫。
  - 聽力、口說：放進 `data/outbox/<setId>/`，產生音檔清單，等你做完音檔再走 `offline-tts.ts`。

## 你要自己把關的（程式檢查不到）

程式只做「機械檢查」，**不會判斷**：
- 正確答案是不是真的唯一、解析是不是對的。
- 題目是不是自然、是不是像真正的 TOEFL。
- 這一組和題庫裡既有題目是不是重複（請先翻 `data/question-sets/` 對應資料夾，避開已有的主題和情境）。

請在交稿前自己逐題核對答案與解析。
