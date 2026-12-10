# Integrated Power · IDE 확장

[![Open VSX](https://img.shields.io/open-vsx/v/EggR0/integrated-power?label=Open%20VSX)](https://open-vsx.org/extension/EggR0/integrated-power)
[![GitHub Release](https://img.shields.io/github/v/release/EggR0/integrated-power?label=GitHub%20Release)](https://github.com/EggR0/integrated-power/releases/latest)

Antigravity IDE와 VS Code에서 AI 사용량과 리셋 시간, GPU 상태 및 작업 큐를 확인하는 확장입니다. 확장 ID는 `EggR0.integrated-power`이며 현재 소스 버전은 **0.16.0**입니다.

## 설치와 연결

1. [Open VSX](https://open-vsx.org/extension/EggR0/integrated-power)에서 설치하거나 [v0.16.0 VSIX](https://github.com/EggR0/integrated-power/releases/download/v0.16.0/integrated-power-0.16.0.vsix)를 받습니다.
2. IDE 액티비티 바에서 **Integrated Power**를 엽니다.
3. 명령 팔레트에서 **Integrated Power: Run First-Run Setup**으로 연결을 점검합니다. 제공자와 저장소 설정은 **Integrated Power: Open Configuration Center**에서 관리합니다.

Antigravity IDE에서 VSIX를 직접 설치하는 Windows 명령은 다음과 같습니다.

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension .\integrated-power-0.16.0.vsix
```

VS Code에서는 `code --install-extension integrated-power-0.16.0.vsix`를 사용합니다. Windows에서 Antigravity IDE용 CLI 경로는 `%LOCALAPPDATA%\Programs\Antigravity IDE\bin\antigravity-ide.cmd`입니다. `%LOCALAPPDATA%\Programs\Antigravity\Antigravity.exe`는 별도 데스크톱 앱을 엽니다.

## 쿼터와 prewarm

- 제공자가 보고한 5시간·주간 잔여율과 리셋 시간을 확인할 수 있습니다.
- 지원되는 한도에서 **Click**은 수동 실행, **Once**는 다음 실행 가능 시점에 한 번 자동 실행, **Always**는 조건을 충족할 때마다 자동 실행입니다. Antigravity 자동 prewarm은 IDE에서 로그인한 활성 계정에 적용됩니다.
- prewarm 메시지에 대상 한도인 **5시간** 또는 **주간**이 표시됩니다. 발송 이후 해당 한도의 쿼터를 다시 확인해 타이머 시작 여부를 알립니다.

## Antigravity 대화 기록 복구

자동 복구 안내 알림은 기본으로 꺼져 있습니다. 알림을 받으려면 `integratedPower.antigravity.autoRecoveryNotifications`를 켭니다. 수동 복구는 명령 팔레트에서 **Antigravity IDE: Repair Conversation History & Restart**를 실행합니다.

## 독립 관제 센터

IPCC는 Windows에서 IDE 없이 사용할 수 있는 별도 앱입니다. 두 제품을 함께 실행하면 로컬 브로커의 작업 큐와 쿼터 설정을 공유합니다. [IPCC 설치 파일](https://github.com/EggR0/integrated-power-control-center/releases/latest)

[프로젝트 문서](https://github.com/EggR0/integrated-power#readme) · [변경 이력](https://github.com/EggR0/integrated-power/blob/main/CHANGELOG.md) · [지원](https://github.com/EggR0/integrated-power/blob/main/SUPPORT.md)
