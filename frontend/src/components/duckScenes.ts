import type { Step } from "./AppLayout";
import type { DuckScene } from "./DuckDialogue";

/** What the duck says on each screen. The lines are general on purpose: they
 * do not name concepts, scores or counts, so they fit any course. */
export const duckScenes: Record<Step | "signin" | "signup", DuckScene> = {
  signin: {
    pose: "waving",
    line: "Oh, good, you’re here. I saved you a seat. The wobbly chair is mine.",
    replies: [
      {
        label: "What do we do here?",
        answer:
          "Bring something from class, then teach it to me in your own words. I’ll help you find the bits worth revisiting.",
      },
    ],
  },
  signup: {
    pose: "papers",
    line: "A fresh notebook! What are we studying first?",
    replies: [
      {
        label: "How much should I bring?",
        answer:
          "One lecture is plenty to start. We can add more when you’re ready. I’ve got extra bookmarks.",
      },
    ],
  },
  upload: {
    pose: "papers",
    line: "What did you bring? I can hold the slides. Probably.",
    replies: [
      {
        label: "What should I bring?",
        answer:
          "A syllabus, lecture slides, or your own notes. One lesson is plenty. I only have two wings.",
      },
      {
        label: "Where do my files go?",
        answer:
          "They show up under Your materials. Open View passages to see exactly what I can read.",
      },
    ],
  },
  check: {
    pose: "magnifier",
    line: "Hang on, glasses on. Let’s find where your notes and slides tell different stories. You decide which one is right.",
    replies: [
      {
        label: "How do I decide?",
        answer:
          "Read the two quotes side by side. If neither settles it for you, we can leave it for office hours.",
      },
    ],
  },
  map: {
    pose: "map",
    line: "Pick an idea and we can follow it back to your notes. I’ve unfolded the map. Folding it again is tomorrow’s problem.",
    replies: [
      {
        label: "Where do I start?",
        answer:
          "Pick any concept and follow one of its lines to see which idea it connects to next.",
      },
      {
        label: "Can I read it as a list?",
        answer: "Yep. Open Outline. Same ideas, no map folding.",
      },
    ],
  },
  explain: {
    pose: "listening",
    line: "All right, you’re the teacher. Pick a few ideas and tell me how they fit together. Take your time. I brought a book.",
    replies: [
      {
        label: "I’m stuck.",
        answer:
          "Start with one idea you’re sure about. Then tell me how the next one connects to it.",
      },
      {
        label: "How much should I write?",
        answer:
          "A few sentences in your own words will do. Explain it as if I’ve never seen the slides.",
      },
    ],
  },
  compare: {
    pose: "comparing",
    line: "Your explanation in one wing, your materials in the other. Let’s find where they tell different stories.",
    replies: [
      {
        label: "What does a flag mean?",
        answer:
          "Something is worth checking. Open it, read the quote, and see whether you’d change what you wrote.",
      },
    ],
  },
  fix: {
    pose: "pencil",
    line: "Pencil’s ready. Want to try the quick check, or read the source first?",
    replies: [
      {
        label: "Give me a clue.",
        answer:
          "Reread the passages beside the quiz. Every answer is in there somewhere, I promise.",
      },
    ],
  },
  exam: {
    pose: "pencil",
    line: "Three questions, then we’ll look at your answers together. Ideas we don’t test stay untested.",
    replies: [
      {
        label: "When are my answers checked?",
        answer: "After you submit all three. You can revise any answer before then. A few sentences in your own words are enough.",
      },
      {
        label: "Does this test the whole map?",
        answer: "Only the ideas those three questions ask about. The results separate concepts and relationships, with untested ideas listed on their own.",
      },
    ],
  },
  notebook: {
    pose: "notebook",
    line: "I left a bookmark where we stopped. Want to revisit one idea before we close the notebook?",
    replies: [
      {
        label: "What should I revisit?",
        answer:
          "Try a topic that’s still open. Start with its source, then see if you can put it in your own words.",
      },
    ],
  },
};
