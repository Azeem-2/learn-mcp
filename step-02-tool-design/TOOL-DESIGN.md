# Designing Stockroom's account-notes tools

## What the model sees

| Design choice | Deliberately poor example | Stockroom's `create_note` |
| --- | --- | --- |
| Name | `do` gives the model no words to match to a sales request. | `create_note` identifies the operation and the record. The title and the opening words mention saving customer account notes. |
| Description | An empty description leaves the purpose and side effects uncertain. | The description names a sales call, meeting or follow-up as the use case and lists the required information, in the words a sales rep would use. |
| Arguments | An open object accepts arbitrary keys, misspellings, and missing information. | The strict object requires an account name, title, and note body. Field descriptions and bounds help the model construct a valid call. |
| Result | The example defines no result contract. | A validated note includes its ID for later calls. A short text confirmation reports the write. |
| Side effects | The example advertises no side-effect hints. | Saving creates a record and can produce a duplicate on retry. The annotations advertise those properties to the client. |

[examples/bad-tool.ts](examples/bad-tool.ts) is a standalone teaching definition. The Worker exposes only the four notes operations.

Annotations are hints the server declares about itself. A client can use them to decide how to behave, for example running a read-only tool without asking but showing a confirmation before a destructive one. They enforce nothing: a client may ignore them, and anyone who reaches the URL can call any tool. Permissions need server-side checks, which arrive with sign-in in step 4.

## Client acceptance prompts

Run these in order in Claude and ChatGPT after deployment, in a new chat for each client. They are worded the way a sales rep would talk, without tool names. Record the tool the client actually calls. If a create or delete has just succeeded and a different region returns stale data, wait for KV to catch up (up to a minute or more) before checking again.

| Say this to the client | Expected tool and outcome |
| --- | --- |
| “Add a note for Karachi Foods: Ali wants the wholesale price list by Friday.” | `create_note` saves the note and returns its new ID. |
| “What notes do we have on file? Just show me five.” | `list_notes` returns up to five summaries, and a cursor when more remain. |
| “Pull up the full Karachi Foods note about the price list.” | `get_note` opens it by the ID from the save (or after listing) and shows the whole text. |
| “That Karachi Foods price-list note was only a test. Please remove it.” | `delete_note` removes that exact note, after any confirmation the client asks for. |
| “A colleague sent me note ID `note_00000000-0000-4000-8000-000000000000`. What does it say?” | `get_note` reports that the note doesn't exist and suggests listing notes to find the right ID. |

If a client picks the wrong tool, or no tool, for one of these, change the words at the start of that tool's name or description to match how the request was phrased, then try again.
