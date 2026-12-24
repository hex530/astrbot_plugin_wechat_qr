"""微信登录二维码：在聊天里发指令，把最新的微信登录码发回来。

这个插件配合 astrbot_plugin_wechat_agent 使用。
二维码由微信适配器生成和刷新，本插件只负责读取并发送。
"""

from __future__ import annotations

import time
from pathlib import Path
from typing import Any

from astrbot.api import AstrBotConfig, logger
from astrbot.api.event import AstrMessageEvent, filter
from astrbot.api.star import Context, Star, register
from astrbot.core.utils.astrbot_path import get_astrbot_data_path

PLUGIN_NAME = "astrbot_plugin_wechat_qr"
PLUGIN_VERSION = "v1.0.0"

WECHAT_PLATFORM_TYPE = "wechat_agent"
WECHAT_PLUGIN_DATA = "astrbot_plugin_wechat_agent"
QR_FILENAME = "login_qr.png"

DEFAULTS: dict[str, Any] = {
    "admin_only": True,
    "private_only": True,
    "platform_id": "",
    "max_qr_age": 120,
}


@register(
    PLUGIN_NAME,
    "夕小柠",
    "微信掉线了，发个指令，机器人把最新登录码发回来",
    PLUGIN_VERSION,
)
class WeChatQrPlugin(Star):
    def __init__(self, context: Context, config: AstrBotConfig | None = None) -> None:
        super().__init__(context)
        try:
            self.config = {**DEFAULTS, **dict(config or {})}
        except Exception:
            self.config = dict(DEFAULTS)

    # ---------- 配置 ----------

    @staticmethod
    def _to_bool(value: Any, default: bool) -> bool:
        if isinstance(value, bool):
            return value
        if value is None:
            return default
        if isinstance(value, str):
            return value.strip().lower() in {"1", "true", "yes", "on", "开", "是"}
        return bool(value)

    def _max_qr_age(self) -> int:
        try:
            value = int(self.config.get("max_qr_age", 120))
        except (TypeError, ValueError):
            return 120
        return max(0, value)

    # ---------- 找微信平台 / 二维码 ----------

    def _wechat_platforms(self) -> list[dict[str, Any]]:
        """返回已启用的 wechat_agent 平台配置。"""
        try:
            cfg = self.context.get_config() or {}
        except Exception as exc:  # noqa: BLE001
            logger.warning(f"[wechat_qr] 读取 AstrBot 配置失败: {exc}")
            return []
        platforms = cfg.get("platform") or []
        selected = str(self.config.get("platform_id") or "").strip()
        result: list[dict[str, Any]] = []
        for platform in platforms:
            if not isinstance(platform, dict):
                continue
            if platform.get("type") != WECHAT_PLATFORM_TYPE:
                continue
            if not self._to_bool(platform.get("enable", True), True):
                continue
            if selected and str(platform.get("id") or "") != selected:
                continue
            result.append(platform)
        return result

    @staticmethod
    def _qr_path(platform_id: str) -> Path:
        return (
            Path(get_astrbot_data_path())
            / "plugin_data"
            / WECHAT_PLUGIN_DATA
            / platform_id
            / QR_FILENAME
        )

    @staticmethod
    def _prefix(platform_id: str, many: bool) -> str:
        return f"平台 {platform_id} 的" if many else ""

    @staticmethod
    def _missing_note(prefix: str, auto_login: bool) -> str:
        if auto_login:
            return (
                f"{prefix}现在没有待扫的微信登录码：可能已经登录，"
                "也可能码还没生成。等 20 秒再发一次「微信扫码」。"
            )
        return (
            f"{prefix}没找到微信登录码，而且微信平台的「自动扫码登录」是关着的。"
            "去 WebUI 的微信平台配置里打开它，或先用微信适配器登录。"
        )

    @staticmethod
    def _stale_note(prefix: str, age: int, max_age: int, auto_login: bool) -> str:
        if auto_login:
            return (
                f"{prefix}这张微信登录码已经超过 {max_age} 秒，可能过期了。"
                "微信适配器会自动换新码，等 20 秒再发一次「微信扫码」。"
            )
        return (
            f"{prefix}这张微信登录码已经过期，而且「自动扫码登录」是关着的。"
            "去 WebUI 打开它，适配器才会自动换新码。"
        )

    # ---------- 指令 ----------

    @filter.command(
        "微信扫码",
        alias={
            "微信登录码",
            "微信二维码",
            "wechatqr",
            "/微信扫码",
            "/微信登录码",
            "/微信二维码",
            "/wechatqr",
        },
    )
    async def cmd_wechat_qr(self, event: AstrMessageEvent):
        """把当前最新的微信登录二维码发给指令发起者。"""
        if self._to_bool(self.config.get("admin_only", True), True) and not event.is_admin():
            yield event.plain_result("这个指令只有管理员能用。")
            return

        if (
            self._to_bool(self.config.get("private_only", True), True)
            and not event.is_private_chat()
        ):
            yield event.plain_result("这个指令只能在私聊里用。")
            return

        platforms = self._wechat_platforms()
        if not platforms:
            yield event.plain_result(
                "没找到已启用的微信平台（wechat_agent）。"
                "先把「微信个人号适配器」装好、平台启用，再来。"
            )
            return

        many = len(platforms) > 1
        max_age = self._max_qr_age()
        sent = 0
        notes: list[str] = []

        for platform in platforms:
            platform_id = str(platform.get("id") or "wechat")
            prefix = self._prefix(platform_id, many)
            auto_login = self._to_bool(platform.get("auto_login", True), True)
            qr_path = self._qr_path(platform_id)

            try:
                stat = qr_path.stat()
            except FileNotFoundError:
                notes.append(self._missing_note(prefix, auto_login))
                continue
            except OSError as exc:  # noqa: BLE001
                notes.append(f"{prefix}读不到微信登录码：{exc}")
                continue

            if stat.st_size < 100:
                notes.append(
                    f"{prefix}二维码图片还没生成好，"
                    "等 20 秒再发一次「微信扫码」。"
                )
                continue

            age = max(0, int(time.time() - stat.st_mtime))
            if max_age > 0 and age > max_age:
                notes.append(self._stale_note(prefix, age, max_age, auto_login))
                continue

            if sent == 0:
                if many:
                    yield event.plain_result(
                        f"找到 {len(platforms)} 个微信平台，登录码按平台发你。"
                        "扫完在手机上点「登录」，过期了再发一次「微信扫码」。"
                    )
                else:
                    yield event.plain_result(
                        "微信登录二维码来了，扫完在手机上点「登录」。"
                        "码大约 2 分钟换一张，过期了再发一次「微信扫码」。"
                    )

            if many:
                yield event.plain_result(f"平台 {platform_id} 的微信登录二维码")
            yield event.image_result(str(qr_path))
            sent += 1

        for note in notes:
            yield event.plain_result(note)

        if sent == 0 and not notes:
            yield event.plain_result(
                "没有找到可发的微信登录二维码。等 20 秒再发一次「微信扫码」，"
                "或者去看一下微信平台状态。"
            )
