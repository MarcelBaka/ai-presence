# AI Presence — raport dla współpracownika (do przeglądu przez AI)

> Ten dokument jest napisany tak, żeby można go było w całości wkleić asystentowi AI (Claude, ChatGPT,
> Gemini…) razem z repozytorium. Na końcu jest lista konkretnych pytań i zadań do rozpatrzenia.

Repozytorium: <https://github.com/MarcelBaka/ai-presence> · gałąź `main` · licencja MIT · Node.js ≥ 18,
zero zależności npm.

## 1. Co to jest

Jedna wtyczka Discord Rich Presence dla wszystkich agentów AI do kodowania naraz:
**Claude Code**, **Codex**, **Antigravity CLI (`agy`)** i **Antigravity desktop (IDE)**. Instalujesz raz,
a Discord sam pokazuje, którego agenta właśnie używasz, w jakim projekcie, co agent robi
(„Editing files”, „Running commands”…), od kiedy, oraz — tam, gdzie agent to zapisuje — prawdziwe
zużycie tokenów i szacowany koszt.

Zastępuje trzy osobne wtyczki: `MarcelBaka/claude-code-discord-presence`,
`MarcelBaka/codex-discord-presence` i **`Raxu14/antigravity-discord-presence` (Twoją)**. Instalator
wykrywa je i na żądanie (`install --migrate`) wyłącza, żeby nie walczyły o kartę.

## 2. Jak to działa (architektura)

```
hook agenta ──► node ~/.ai-presence/app/src/hook.js <narzędzie> <Zdarzenie>
                  adapter.parse() → wspólne zdarzenie (tylko metadane) → state/inbox/*.json
                  budzi demona (albo go uruchamia)
Antigravity desktop (brak hooków) ──► demon odpytuje lokalny serwer językowy (tylko odczyt)

jeden demon: rejestr sesji → wybór sesji → karta → Discord IPC (lokalny socket, bez bota/tokenu)
```

- **Adaptery** (`src/adapters/claude.js`, `codex.js`, `antigravity.js`) tłumaczą natywne payloady
  hooków na 10 typów zdarzeń (`src/schema.js`). `normalize()` przepuszcza tylko białą listę pól —
  treść promptów, wejścia narzędzi, ścieżki plików i komendy nigdy nie trafiają nawet do skrzynki.
- **Źródło desktop** (`src/sources/antigravity-desktop.js`) — **zaadaptowany Twój kod**: plik
  `~/.gemini/antigravity/daemon/hub_*.json`, Connect-JSON do
  `exa.language_server_pb.LanguageServerService` na `127.0.0.1`, metody `GetAllCascadeTrajectories`,
  `GetCascadeTrajectorySteps`, `ReadProject`, `GetCascadeTrajectoryGeneratorMetadata` (tokeny),
  `RetrieveUserQuotaSummary` (limity), `GetUserStatus` (tylko nazwa planu). Mapowanie typów kroków na
  aktywności też pochodzi od Ciebie. Różnica: zamiast budować kartę bezpośrednio, źródło emituje te
  same zdarzenia co hooki, więc wybór sesji i karta są wspólne dla wszystkich agentów.
- **Jeden demon** (`src/daemon.js`), singleton na sockecie z blokadą. Uruchamiany przez pierwszy hook;
  przy Antigravity desktop — przez element autostartu w trybie `--resident` (desktop nie ma hooków,
  więc inaczej nic by go nie uruchomiło). Sam kończy pracę po 30 min bez sesji (poza trybem resident).
- **Wybór sesji** (`src/registry.js`): przypięta → ostatnia *interakcja użytkownika* (prompt,
  otwarcie/wznowienie sesji, odpowiedź na prośbę o zgodę, w desktopie: otwarcie rozmowy) → ostatni
  prompt → bieżąca/ostatnio aktywna. Praca agenta w tle nigdy nie zabiera karty. Remisy zostają przy
  bieżącej sesji (brak migotania).
- **Żywotność**: właściciel sesji = proces agenta identyfikowany przez PID **i czas startu**
  (odporne na ponowne użycie PID). Linux: `/proc`; macOS: `ps`; Windows: CIM.
- **Discord**: osobna aplikacja na narzędzie (nazwa aplikacji = „Watching Claude Code / Codex /
  Antigravity”); przy zmianie narzędzia demon łączy się ponownie z właściwym ID. Domyślny typ
  „Watching”, żeby karta pokazywała się obok rozszerzenia VS Code (vscord, „Playing”).
- **Tokeny**: Claude — transkrypt JSONL, deduplikacja po `message.id`, subagenci; Codex — rollout
  `token_count` (różnice sum) i `token_usage_record` po `response_id`; Antigravity desktop —
  `generatorMetadata.chatModel.usage` z serwera; Antigravity CLI — tylko jeśli serwer zna ID rozmowy.
  **Nigdy nie szacujemy z długości tekstu.**

## 3. Antigravity CLI — ważne decyzje

Na podstawie integracji agy w `thedotmack/claude-mem` (sprawdzonej tam na agy 1.2.1–1.4.9):
hooki w `~/.gemini/config/hooks.json` (nie w `settings.json`), stdin camelCase **bez nazwy zdarzenia**
(nazwa idzie w linii komend), stdout musi być dokładnie `{}`, agy dzieli komendę po spacjach bez
powłoki (ścieżki bez spacji; na Windows ścieżki 8.3). **Nie rejestrujemy `PreToolUse`** — agy traktuje
„allow” z hooka jako automatyczną zgodę, więc obeszlibyśmy pytania o uprawnienia. Aktywność bierzemy
z `PostInvocation` + `tool_calls` z transkryptu; nowy prompt rozpoznajemy po węźle `USER_INPUT`
przy `PreInvocation`.

## 4. Co jest zweryfikowane, a co nie

| Obszar | Stan |
|---|---|
| Testy automatyczne | 40/40 lokalnie przy pierwszym wydaniu; w 1.0.3 52 testy, CI zielone na wszystkich 9 zadaniach (unit, 11 scenariuszy end-to-end z prawdziwymi procesami hooków i demona + atrapa Discorda, instalator w tymczasowym katalogu domowym, desktop z atrapą serwera Antigravity, demo) |
| CI GitHub (Ubuntu/macOS/Windows × Node 18/20/22) | ✅ wszystkie 9 zadań zielone od `8ccd807` (wcześniej na macOS: przestarzały snapshot procesów — naprawione w `f83653c`; wyścig w teście 7 — naprawiony w `8ccd807`) |
| Claude Code na żywo | ✅ Claude Code 2.1.332: SessionStart → Thinking → Running commands → prawdziwe tokeny → Waiting → wyczyszczenie przy SessionEnd |
| Prawdziwy klient Discord | ✅ macOS i Windows (29.11.2026); Linux tylko atrapa mówiąca tym samym protokołem |
| Prawdziwy Codex / agy | Codex ✅ na Windows (CLI 0.171, #2); agy ❌ formaty z implementacji referencyjnych |
| **Antigravity desktop na prawdziwej aplikacji** | ✅ Windows 11, ai-presence 1.1.3 (Twoje zrzuty w README, #13, 01.12.2026): Thinking / Using tools / Waiting for input / Idle z prawdziwymi tokenami. Do sprawdzenia: brak nazwy projektu na karcie („Using Antigravity”), plan i limity w podpowiedzi, macOS |
| macOS / Windows na prawdziwym sprzęcie | ✅ macOS 13 (REPORT.md) i Windows 11 (#2), 29.11.2026 |

## 5. Prośby do Ciebie (do rozpatrzenia)

1. **ID aplikacji Discord „Antigravity”.** W Twoim repo go nie ma (`YOUR_APPLICATION_ID`, w testach
   `123456789012345678`). Jeśli masz swoją aplikację, podaj Application ID — wpiszemy ją jako domyślną
   w `src/common.js` (`DEFAULT_APPS.antigravity`). Najlepiej z własną ikoną (nie logo Google).
2. **Test na prawdziwym Antigravity desktop**:
   ```bash
   git clone https://github.com/MarcelBaka/ai-presence && cd ai-presence
   node bin/ai-presence.js install --migrate      # wyłączy też Twoją wtyczkę (enabled:false, z kopią)
   node bin/ai-presence.js set-app antigravity <TWOJE_ID>
   node bin/ai-presence.js doctor
   node bin/ai-presence.js status                 # co jest na karcie i dlaczego
   ```
   Sprawdź: status pracy/zgody/oczekiwania, tokeny, projekt, przełączanie między rozmowami, zamknięcie
   aplikacji. Logi: `node bin/ai-presence.js logs`.
3. **Czy Antigravity CLI ma własny serwer z plikiem `hub_*.json`?** Zakładamy możliwe
   `~/.gemini/antigravity-cli/daemon/`. Jeśli tak i jeśli zna ID rozmów CLI, agy dostanie prawdziwe
   tokeny; jeśli nie — tokenów dla CLI po prostu nie ma.
4. **Czego z Twojej wtyczki brakuje?** Świadomie pominięte na razie: rotacja linii statusu z limitami
   co 15 s (limity są w podpowiedzi obrazka), stany „Task done / Stopped / Hit an error” przez 10 min,
   tytuł rozmowy (`showTitle`), etykiety PL. Oceń, które warto przenieść.
5. **Przegląd kodu `src/sources/antigravity-desktop.js`** — czy dobrze rozumiemy pola API
   (`status`, `latestExecutorTerminationReason`, `lastUserViewTime`, `CORTEX_STEP_STATUS_WAITING`)?

## 6. Checklista dla AI przeglądającego projekt

- [ ] Czy `normalize()` (`src/schema.js`) na pewno odcina wszystko poza metadanymi (prywatność)?
- [ ] Czy reguły wyboru w `src/registry.js` (`select`) nie pozwalają pracy w tle przejąć karty?
- [ ] Czy źródło desktop poprawnie emituje `session_start`/`focus`/`prompt` (datowane czasem
      ostatniego obejrzenia rozmowy, a nie „teraz”)?
- [ ] Czy instalator nigdy nie modyfikuje cudzych hooków i zawsze robi kopię (`src/install.js`)?
- [ ] Czy hook zawsze kończy się kodem 0, szybko i bez wypisywania niczego poza wymaganym `{}`
      dla agy (`src/hook.js`)?
- [ ] Czy obsługa błędów API Antigravity degraduje do „brak danych”, a nie do zgadywania?
- [ ] Ryzyka: nieudokumentowane API desktopu; zmiany formatu hooków agy; limity Discorda (min. 4 s
      między aktualizacjami — jest koalescencja).

## 7. Mapa plików

| Plik | Rola |
|---|---|
| `src/hook.js` | wspólny punkt wejścia hooków |
| `src/adapters/*.js` | Claude Code, Codex, Antigravity CLI |
| `src/sources/antigravity-desktop.js` | Antigravity desktop (na bazie Twojego kodu) |
| `src/registry.js` | stan sesji i wybór sesji |
| `src/daemon.js` | jedyny proces w tle |
| `src/presence.js` | treść karty |
| `src/usage/*.js` | prawdziwe tokeny i koszt |
| `src/install.js`, `src/autostart.js` | instalacja, migracja, autostart |
| `src/discord-ipc.js`, `src/fake-discord.js` | klient Discord IPC i atrapa do testów/demo |
| `test/*.test.js` | testy (`npm test`) |
| `README.md`, `REPORT.md`, `docs/adapters.md` | dokumentacja, raport weryfikacji, jak dodać agenta |
