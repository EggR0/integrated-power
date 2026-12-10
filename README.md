# Integrated Power

[![Open VSX](https://img.shields.io/open-vsx/v/EggR0/integrated-power?label=Open%20VSX)](https://open-vsx.org/extension/EggR0/integrated-power)
[![GitHub Release](https://img.shields.io/github/v/release/EggR0/integrated-power?label=IP%20Release)](https://github.com/EggR0/integrated-power/releases/latest)
[![Control Center Release](https://img.shields.io/github/v/release/EggR0/integrated-power-control-center?label=IPCC%20Release)](https://github.com/EggR0/integrated-power-control-center/releases/latest)

Integrated Power는 AI 사용량과 리셋 시간, 로컬 GPU 상태, 에이전트 작업 및 승인을 확인하는 도구입니다. IDE 확장 **IP**와 독립 데스크톱 앱 **IPCC**는 같은 로컬 브로커를 사용합니다.

| 제품 | 시작하기 |
| --- | --- |
| **IP · Antigravity IDE / VS Code 확장** | [Open VSX](https://open-vsx.org/extension/EggR0/integrated-power)에서 `EggR0.integrated-power`를 설치하거나 [v0.16.0 VSIX](https://github.com/EggR0/integrated-power/releases/download/v0.16.0/integrated-power-0.16.0.vsix)를 받습니다. |
| **IPCC · 독립 데스크톱 관제 센터** | [IPCC v0.16.0 릴리스](https://github.com/EggR0/integrated-power-control-center/releases/tag/v0.16.0)에서 Windows x64 설치 파일을 받습니다. 설치 후 IDE 없이 실행할 수 있습니다. |

## IDE 확장 빠른 시작

1. 설치 후 액티비티 바에서 **Integrated Power** 아이콘을 엽니다.
2. 명령 팔레트에서 **Integrated Power: Run First-Run Setup**을 실행하고 사용할 제공자의 연결을 확인합니다.
3. **Integrated Power: Open Configuration Center**에서 제공자, 대시보드, 브로커 및 저장소를 설정합니다.

VSIX를 직접 설치할 때는 제품별 CLI를 사용합니다. Antigravity IDE의 Windows 예시는 아래와 같습니다.

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension .\integrated-power-0.16.0.vsix
```

VS Code CLI가 설치되어 있으면 다음 명령을 사용할 수 있습니다.

```text
code --install-extension integrated-power-0.16.0.vsix
```

## 쿼터와 prewarm

- Gemini, Argon, Claude 및 Codex에서 제공자가 보고한 5시간·주간 잔여량과 리셋 시간을 표시합니다. Claude Direct의 로컬 사용량은 별도로 집계합니다.
- 지원되는 한도는 버튼으로 prewarm을 요청할 수 있습니다. **Click**은 수동 실행, **Once**는 다음 실행 가능 시점에 한 번 자동 실행, **Always**는 실행 조건을 충족할 때마다 자동 실행입니다.
- IP와 IPCC는 5시간·주간 prewarm 상태를 구분해 표시합니다. 실행 요청이 전달되면 발송 상태를 표시하고, 이후 쿼터를 다시 읽어 해당 타이머의 시작을 확인합니다.
- IP의 Antigravity 자동 prewarm은 IDE에 로그인한 활성 계정에 적용됩니다. IPCC에서는 Antigravity 계정 카드별로 자동 모드를 설정할 수 있습니다.

## Antigravity 대화 기록 복구

복구 가능한 대화가 발견됐을 때 뜨는 자동 알림은 기본으로 꺼져 있습니다. 알림을 받으려면 IDE 설정에 `integratedPower.antigravity.autoRecoveryNotifications`를 켭니다. 명령 팔레트의 **Antigravity IDE: Repair Conversation History & Restart**에서 수동으로 복구할 수 있습니다.

## 브로커와 로컬 실행

- IP와 IPCC는 루프백 브로커를 통해 작업 큐, 승인, 실행 기록과 쿼터 설정을 공유합니다. 기본 주소는 `127.0.0.1:37241`입니다.
- Codex·Agy 실행에는 해당 CLI 및 로그인 환경이 필요합니다. 로컬 실행에는 Ollama 또는 vLLM을 연결하며, 지원되는 환경에서는 `qwen3.8:27b`를 우선 선택합니다.
- 작업 데이터는 기본적으로 로컬 원장에 저장합니다. Google Drive 인입·아티팩트 보관 및 GitHub 기반 지식 저장소는 별도 연결이 필요한 기능입니다.

## 소스와 문서

- 소스 버전 **0.16.0** · IP [확장 소스](packages/vscode-extension) · IPCC [앱 소스](packages/control-center) · [독립 IPCC 저장소](https://github.com/EggR0/integrated-power-control-center)
- [변경 이력](CHANGELOG.md) · [릴리스 가이드](docs/distribution/release-and-deployment-guide.ko.md) · [지원](SUPPORT.md)
- [브로커와 클라이언트](docs/reference/cross-platform-broker-ipcc.ko.md) · [Google Drive 연결](docs/guides/google-drive-mcp-setup.ko.md) · [저장소 옵션](docs/guides/storage-backends.ko.md)
- [PolyForm Strict License 1.0.0](LICENSE) · [상업용 라이선스 문의](COMMERCIAL-LICENSING.md)
