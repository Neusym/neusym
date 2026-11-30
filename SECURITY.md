# Security Policy

Security, authority enforcement, and verifiable accountability are core design invariants of Neusym.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues or pull requests.**

Instead, report suspected security issues privately by emailing **security@neusym.com** (or using GitHub Private Vulnerability Reporting on the repository) with:

- A clear description of the vulnerability and affected package(s) (`@neusym/*`)
- Reproduction steps or a minimal proof-of-concept test
- Affected authority level (`review`, `draft`, `execute`, `commit`) or invariant (guard Phase 1 isolation, taint propagation, secret redaction, tenant isolation, package digest verification, sandbox isolation, or approval/grant binding)
- Any suggested remediation

We aim to acknowledge reports within **48 hours** and provide an assessment and remediation timeline within **5 business days**.

## Security Scope & Invariants

High-priority security areas in the Open Source runtime include:

- **Kernel guard & context isolation:** Bypassing read-only Phase 1 guards (`PHASE1_WRITE_FORBIDDEN`), context tenant/actor/mode/capture latching, or level ceilings (`Z5–Z8`)
- **Prompt injection & taint tracking:** Untrusted inputs triggering unauthorized writes or bypassing `injection-guard`
- **Secret & cross-tenant DLP leakage:** Secret values escaping `secrets@1` redaction or crossing tenant boundaries in `output.release` / `context.build`
- **Write-ahead journaling & bound approvals:** Duplicate writes on timeout, argument tampering (`ACTION_ARGS_CHANGED`), or self-approval bypasses
- **Supply-chain & sandbox boundaries:** Digest lock (`neusym.lock.json`) / symlink bypasses in `@neusym/loader`, or container/secret escapes in `@neusym/engine-runner-docker` / `@neusym/kit-sandbox`
- **Memory governance (`Z14`):** Candidate or untrusted memory influencing authorization guards

## Disclosure Policy

We follow coordinated vulnerability disclosure and credit reporters (if desired) once a fix is released.
