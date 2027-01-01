import { expect, test } from "bun:test";
import { justTalk } from "../src/talk";

test("plain writing and small talk need no tools", () => {
  for (const t of ["write me a short story about a dragon", "Write a poem about rain", "hey", "hi there, how are you?", "thanks so much!", "write an email to my boss saying im sick", "tell me a joke", "give me a list of names for my cat"]) expect([t, justTalk(t)]).toEqual([t, true]);
});
test("anything that may be about the project keeps them", () => {
  for (const t of ["nice, now add a button", "write a story page for my website", "write a summary of this repo", "make a list of bugs", "write a review of auth.ts", "hi can you fix the login", "write a readme", "create a snake game", "write a song and save it", "cool now write tests", "write an article in docs/intro", "great, go on"]) expect([t, justTalk(t)]).toEqual([t, false]);
});
