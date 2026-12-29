# Legacy schema fixtures

Frozen copies of the pre-native desktop sources, kept only as test fixtures:
`store/shared/tests.rs` extracts the original SQLite schema strings from them
(`mono_transcripts` table DDL, `MIGRATION_V1`) to prove the shared database
opens with the historical schema without migration.

- `mono_transcript.rs`, `session_store.rs` — verbatim from the retired
  `src-tauri/src/` before its removal. Do not edit; they are reference data,
  not compiled code (subdirectories of `tests/` are not Cargo targets).
