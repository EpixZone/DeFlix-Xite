const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

function viewer(original) {
  const writes = [];
  function cmd(command, params, reply) {
    if (command === "fileGet") return reply(JSON.stringify({ post: [original] }));
    if (command === "recordSign") {
      const [draft] = params;
      for (const field of ["ctx", "epix_record_proof"]) {
        if (Object.hasOwn(draft, field)) return reply({ error: "Reserved field " + field });
      }
      return reply({ ...draft, sign: "new", epix_record_proof: { signer: "new" } });
    }
    if (command === "fileWrite") writes.push(params[1].post[0]);
    reply("ok");
  }
  const app = { Page: { cmd }, Text: { fileEncode: value => value } };
  app.window = app;
  for (const script of ["utils/Deferred", "utils/LogMixin", "User"]) {
    const filename = require.resolve("../js/" + script + ".js");
    runInNewContext(readFileSync(filename, "utf8"), app, { filename });
  }
  const user = new app.User();
  user.xid_directory = "test.epix";
  return { user, writes };
}

const comment = {
  comment_id: 7, video_id: "one", body: "Original", nonce: "abc", date_added: 100,
  clock: 120, author: "test", sign: "old", post_id: 42, epix_record_proof: { signer: "old" }
};

test("deleting a hybrid comment signs a fresh tombstone with the same origin", () => {
  const { user, writes } = viewer(comment);
  user.deleteComment(comment.comment_id);
  assert.equal(writes.length, 1);
  const [saved] = writes;
  assert.equal(saved.nonce, comment.nonce);
  assert.equal(saved.date_added, comment.date_added);
  assert.equal(saved.supersedes, comment.clock);
  assert.ok(saved.clock > comment.clock);
  assert.equal(saved.deleted, true);
  assert.equal(saved.body, "");
  assert.equal(saved.epix_record_proof.signer, "new");
});

test("editing a scoped comment leaves the context and proof to the node", () => {
  const scoped = { ...comment, ctx: "old" };
  const { user, writes } = viewer(scoped);
  user.editRecordById("comments", "comment_id", comment.comment_id, { ...scoped, body: "Edited" }, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body, "Edited");
  assert.equal(writes[0].deleted, false);
  assert.equal(writes[0].supersedes, comment.clock);
  assert.equal(writes[0].sign, "new");
});
