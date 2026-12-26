// Run with Node 22.13+ and Playwright Chromium, using the Xite's actual SQL.
const assert = require("node:assert/strict");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test, before, after } = require("node:test");
const { chromium } = require(process.env.EPIX_BROWSER_TEST_TOOLS
  ? path.join(process.env.EPIX_BROWSER_TEST_TOOLS, "playwright") : "playwright");

let browser;
before(async () => { browser = await chromium.launch({ executablePath: process.env.EPIX_CHROMIUM_PATH }); });
after(async () => { if (browser) await browser.close(); });

async function fixture(t, route = "", interrupt = null) {
  const db = new DatabaseSync(":memory:");
  const errors = [];
  const queries = [];
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  t.after(async () => {
    await page.close();
    db.close();
    assert.deepEqual(errors, []);
  });
  page.on("pageerror", e => errors.push(e.message));
  db.exec("CREATE TABLE json(json_id INTEGER PRIMARY KEY, directory TEXT)");
  for (const [table, { cols }] of Object.entries(require("../dbschema.json").tables)) {
    db.exec("CREATE TABLE " + table + "(" + cols.map(col => col.join(" ")).join(",") + ")");
  }
  db.exec(`
    INSERT INTO json VALUES (1,'users/test.epix'), (2,'users/guest.epix');
    INSERT INTO video(video_id,title,category,date_added) VALUES ('one','First film','Drama',100);
    INSERT INTO video_like(key,json_id) VALUES ('one',1);
  `);
  await page.exposeFunction("readRows", (sql, params) => {
    queries.push([sql, params]);
    try { return db.prepare(sql).all(params); }
    catch (err) { errors.push(err.message); return { error: err.message }; }
  });
  // Only the local write path below indexes these test records. There is
  // deliberately no notification back to the writer.
  await page.exposeFunction("insertComment", row => {
    db.prepare("INSERT INTO comment VALUES (?,?,?,?,?,1)")
      .run(row.comment_id, row.video_id, row.reply_to, row.body, row.date_added);
  });
  const wrapper = `<!doctype html><style>iframe{width:100%;height:95vh;border:0}</style>
    <script>
      const info = {address:"deflix",cert_user_id:"test@xid.epix",xid_directory:"test.epix"};
      const index = {categories:[{name:"Drama",slug:"drama",count:1}],total:1};
      const media = {video:[{video_id:"one",sources:[{src:"data:,",type:"video/webm"}]}]};
      const interrupt = ${JSON.stringify(interrupt)};
      window.push = (cmd,params) => document.querySelector("iframe").contentWindow.postMessage({cmd,params}, location.origin);
      window.notify = event => push("setSiteInfo", {...info,event});
      window.go = url => push("wrapperPopState", {state:{url}});
      addEventListener("message", async ({source,data}) => {
        const {cmd,params,id} = data;
        if (cmd === "response" && data.result === "pong") return window.pong = true;
        if (cmd === "innerReady") return push("wrapperOpenedWebsocket");
        let result = {};
        if (cmd === "siteInfo") result = info;
        if (cmd === "fileGet") result = JSON.stringify(params.inner_path === "data/videos.json" ? index : media);
        if (cmd === interrupt && !window.releaseStartup) {
          result = cmd === "siteInfo" ? {address:"obsolete"} : JSON.stringify({total:99});
          await new Promise(resolve => {
            window.releaseStartup = resolve;
            push("wrapperClosedWebsocket");
            push("wrapperOpenedWebsocket");
          });
        }
        if (cmd === "recordSign") result = params[0];
        if (cmd === "fileWrite" && params[0].endsWith("/comments.json")) {
          await insertComment(JSON.parse(atob(params[1])).post[0]);
          result = "ok";
        }
        if (cmd === "sitePublish") result = "ok";
        if (cmd === "dbQuery") {
          result = await readRows(...params);
          if (window.hold && params[1].q === "%First%") await new Promise(resolve => window.release = resolve);
        }
        source.postMessage({cmd:"response",to:id,result},location.origin);
      });
    </script><iframe src="/index.html?${route}"></iframe>`;
  await page.route("**/*", r => {
    const url = new URL(r.request().url());
    if (url.origin !== "http://localhost") return r.abort();
    if (url.pathname === "/") return r.fulfill({ contentType: "text/html", body: wrapper });
    if (!/^\/(index\.html|(?:js|css|img)\/[\w./-]+)$/.test(url.pathname)) return r.abort();
    return r.fulfill({ path: path.join(__dirname, "..", url.pathname) });
  });
  await page.goto("http://localhost/");
  const frame = page.frames()[1];
  await frame.locator(".shell-main").waitFor();
  return { db, frame, page, queries };
}

for (const command of ["siteInfo", "fileGet"]) {
  test("startup recovers from a lost " + command + " and ignores its late reply", async t => {
    const { frame, page, queries } = await fixture(t, "", command);
    await frame.locator(".row-strip").first().waitFor();
    // Wait until the frame has processed the obsolete response.
    await page.evaluate(async () => {
      await releaseStartup();
      push("ping");
    });
    await page.waitForFunction(() => window.pong);
    assert.equal(await frame.evaluate(() => Page.site_info.address), "deflix");
    assert.equal(await frame.evaluate(() => Page.index.total), 1);
    assert.equal(await frame.locator(".shell-main").count(), 1);
    assert.equal(queries.length, 1, "only the new connection mounted the library");
  });
}

test("library, search and category react to inserts, deletes and index changes", async t => {
  const { db, frame, page, queries } = await fixture(t);
  await frame.locator(".row-strip").first().waitFor();
  assert.equal(await frame.locator(".row-strip").count(), 2);
  assert.equal(queries.length, 1, "all landing rows share one subscription");
  db.exec("INSERT INTO video(video_id,title,category,date_added) VALUES ('two','Second film','Drama',120)");
  await page.evaluate(() => notify(["file_done","data/catalog/drama.json"]));
  await frame.locator(".film-title").filter({ hasText: "Second film" }).first().waitFor();
  await page.evaluate(() => {
    index.total = index.categories[0].count = 2;
    notify(["file_done","data/videos.json"]);
  });
  await frame.getByText("2 films", { exact: true }).waitFor();

  const search = frame.getByRole("searchbox");
  await page.evaluate(() => window.hold = true);
  await search.fill("First");
  await page.waitForFunction(() => !!window.release);
  await search.fill("Second");
  await frame.locator(".film-grid .film-title").filter({ hasText: "Second film" }).waitFor();
  await page.evaluate(() => release());
  db.exec("UPDATE video SET title='Second release' WHERE video_id='two'");
  await page.evaluate(() => notify(["updated",true]));
  await frame.getByText("Second release").waitFor();
  assert.equal(await search.inputValue(), "Second");
  assert.equal(await frame.locator(".film-title").count(), 1);
  await search.fill("");
  await frame.locator(".row-all").click();
  await frame.locator(".browse").waitFor();
  await frame.locator("[data-sort=title]").click();
  await frame.getByText("Second release").waitFor();
  db.exec("DELETE FROM video WHERE video_id='one'");
  await page.evaluate(() => notify(["file_deleted","data/catalog/drama.json"]));
  await frame.getByText("1 films", { exact: true }).waitFor();
  assert.equal(await frame.locator(".film-title").textContent(), "Second release");
  assert.equal(await frame.locator("[data-sort=title].active").count(), 1);
});

test("comments and likes update during playback without losing typed replies", async t => {
  const { db, frame, page } = await fixture(t, "Watch/one");
  await frame.locator(".watch-player video").waitFor();
  await frame.locator(".watch-like.active").waitFor();
  // Use a local stream. A new play element or load() would disconnect it.
  await frame.evaluate(async () => {
    window.movie = document.querySelector("video");
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    movie.muted = true;
    movie.srcObject = canvas.captureStream(15);
    window.timer = setInterval(() => ctx.fillRect(0, 0, 10, 10), 60);
    await movie.play();
  });
  await frame.locator(".comment-input").fill("Keep my draft");
  db.exec("INSERT INTO comment VALUES (1,'one',NULL,'First comment',100,2)");
  await page.evaluate(() => notify(["file_done","data/users/guest.epix/comments.json"]));
  await frame.getByText("First comment").waitFor();
  assert.equal(await frame.locator(".comment-input").inputValue(), "Keep my draft");
  await frame.getByText("Reply", { exact: true }).click();
  await frame.locator(".comment-input").fill("Keep my reply");
  db.exec(`
    INSERT INTO comment VALUES (2,'one','1_users/guest.epix','Another reply',200,2);
    INSERT INTO video_like(key,json_id) VALUES ('one',2);
    INSERT INTO rating(key,stars,json_id) VALUES ('one',4,2);
  `);
  await page.evaluate(() => notify(["site_done"]));
  await frame.getByText("Another reply").waitFor();
  await frame.locator(".watch-like").filter({ hasText: "2" }).waitFor();
  await frame.locator(".rate-meta").filter({ hasText: "4 from 1" }).waitFor();
  assert.equal(await frame.locator(".comment-input").inputValue(), "Keep my reply");
  await page.evaluate(() => {
    info.cert_user_id = null;
    info.xid_directory = null;
    notify(["cert_changed"]);
  });
  await frame.locator(".watch-like:not(.active)").waitFor();
  await frame.locator(".comment-gate").waitFor();
  assert.ok(await frame.evaluate(() => {
    clearInterval(timer);
    return movie === document.querySelector("video") && !movie.paused && movie.currentTime > 0;
  }));
});

test("navigation and reconnect keep only the active view subscribed", async t => {
  const { db, frame, page, queries } = await fixture(t, "Category/Drama");
  await frame.locator(".film-title").waitFor();
  await page.evaluate(() => go("Series/pair"));
  await frame.getByText("Series not found").waitFor();
  db.exec("UPDATE video SET series='Pair', series_id='pair', episode=1");
  await page.evaluate(() => notify(["file_done","data/catalog/drama.json"]));
  await frame.locator(".episode").waitFor();
  await frame.locator(".episode").click();
  await frame.locator(".watch-title").waitFor();
  db.exec("INSERT INTO video(video_id,title,category,series_id,episode) VALUES ('two','New episode','Drama','pair',2)");
  await page.evaluate(() => notify(["file_done","data/catalog/drama.json"]));
  await frame.getByText("Next episode").waitFor();
  await page.evaluate(() => go("Category/Drama"));
  await frame.locator(".film-episodes").waitFor();
  await page.evaluate(() => push("wrapperClosedWebsocket"));
  const start = queries.length;
  db.exec("INSERT INTO video(video_id,title,category) VALUES ('three','After reconnect','Drama')");
  await page.evaluate(() => {
    notify(["file_done","data/catalog/drama.json"]);
    push("wrapperOpenedWebsocket");
  });
  await frame.getByText("After reconnect").waitFor();
  assert.equal(queries.length, start + 1, "only the category query came back");
  assert.equal(await frame.locator("video").count(), 0);
});

test("a cached category accepts new media even with unchanged SQL rows", async t => {
  const { db, frame, page } = await fixture(t, "Watch/one");
  await frame.locator(".watch-player video").waitFor();
  db.exec("INSERT INTO video(video_id,title,category) VALUES ('two','New film','Drama')");
  await page.evaluate(() => go("Watch/two"));
  await frame.locator(".watch-player-missing").waitFor();
  await page.evaluate(() => {
    media.video.push({ video_id: "two", sources: [{ src: "data:,second", type: "video/webm" }] });
    notify(["file_done", "data/catalog/drama.json"]);
  });
  await frame.locator(".watch-player video").waitFor();
  assert.equal(await frame.locator("video source").getAttribute("src"), "data:,second");
});

test("a local write refreshes its thread without a file event", async t => {
  const { frame } = await fixture(t, "Watch/one");
  await frame.locator(".comment-input").fill("Writer sees this");
  await frame.getByRole("button", { name: "Comment", exact: true }).click();
  await frame.locator(".comment-body").filter({ hasText: "Writer sees this" }).waitFor();
  assert.equal(await frame.locator(".comment-input").inputValue(), "");
  assert.equal(await frame.locator(".comment").count(), 1);
});

test("a delayed comment response cannot clear another film's submission", async t => {
  const { db, frame, page } = await fixture(t, "Watch/one");
  db.exec("INSERT INTO video(video_id,title,category) VALUES ('two','Second film','Drama')");
  const input = frame.locator(".comment-input");
  const submit = frame.getByRole("button", { name: "Comment", exact: true });
  await input.waitFor();
  await frame.evaluate(() => {
    window.submissions = [];
    Page.user.comment = (video, body, reply, done) => submissions.push(done);
  });
  await input.fill("First film");
  await submit.click();
  await page.evaluate(() => go("Watch/two"));
  await frame.locator(".watch-title").filter({ hasText: "Second film" }).waitFor();
  await input.fill("Second film");
  await submit.click();
  await frame.locator(".comment-input:disabled").waitFor();
  await frame.evaluate(() => {
    submissions[0](true);
    return new Promise(resolve => requestAnimationFrame(() => resolve()));
  });
  assert.equal(await input.inputValue(), "Second film");
  assert.equal(await input.isDisabled(), true);
  await frame.evaluate(() => submissions[1](true));
  await frame.waitForFunction(() => !document.querySelector(".comment-input").disabled);
  assert.equal(await input.inputValue(), "");
});
