<!-- Release-notes skeleton. Entries accumulate in ./Changelog.md as PRs land;
     before publishing a release, distill them:
     - user-visible changes only — no dev tooling, CI fixes, or refactors whose
       effect is already covered by another entry
     - describe outcomes, not internals: no internal module names, IPC or
       protocol details, or implementation mechanics — write what the user
       observes, not how the code achieves it
     - one line per theme: merge entries that share a root cause
     - each entry fits a single readable line (about 60 CJK characters); if it
       overflows, it is packing multiple themes or detail that belongs in the
       linked issue/PR — split it or drop the detail
     - line grammar: open with a verb (修复/新增/优化), with the platform
       first (Windows/macOS/Linux) when the change is platform-specific;
       merge sub-symptoms as 主题：症状、症状; full-width punctuation,
       「」 for UI labels, backticks for config keys and commands
     - platform entries sit under their platform heading (bold, emoji
       prefixed, ordered Windows/macOS/Linux, combined for pairs like
       macOS/Linux) at the end of their section;
       scripts-workflow/group_platforms.sh regroups, --check verifies
     HTML comments are stripped by the update dialog's sanitizer and hidden on
     GitHub, so they never reach users. -->
## v1.4.2

<details>
<summary><strong> 🐞 修复问题 </strong></summary>

- 修复首次新建本地或远程配置后，订阅已选中但节点未加载的问题
- 修复订阅自动更新遇到内核忙碌时，节点仍停留在旧版本的问题
- 修复连续切换多个策略组时，部分节点选择丢失的问题
- 修复本地或 WebDAV 备份恢复失败时，原配置可能被部分覆盖的问题
- 修复网络体检将平台或出口查询失败误报为 IPv6 异常、将探测超时显示为正常的问题

**🖥️ Windows**

- Windows：修复取消服务卸载或卸载失败后内核可能停止运行的问题
- Windows：修复休眠唤醒后网络较晚恢复时，代理和 DNS 未及时恢复的问题

</details>

## v1.4.1

<details>
<summary><strong> 🐞 修复问题 </strong></summary>

- 修复 PAC 保存后端口被固定，以及自定义代理地址时 PAC 失效的问题
- 修复「DNS 覆写」保存失败后原有配置丢失的问题
- 修复撤销快捷规则时一并清除后续修改的问题
- 修复链式代理草稿误显示已连接，以及断开时影响原有节点选择和其他代理链的问题

**🖥️ Windows**

- Windows：修复启动、关闭系统代理或退出时覆盖其他应用代理设置的问题
- Windows：修复安装、卸载或更改自启动时干扰其他代理客户端、共享服务和启动项的问题

</details>

## v2.5.10

<details>
<summary><strong> 🐞 修复问题 </strong></summary>

- 修复全局模式缺少 `GLOBAL` 策略组，无法单独选择全局出口
- 修复服务模式下，SSH 节点的 `private-key` 使用私钥文件时内核无法启动
- 修复服务模式下，内核更新的 GEO 数据库不会同步回应用目录，导致使用新分类的规则无法通过校验
- 修复订阅的 DNS 配置变化后，「DNS 覆写」实际已关闭但开关仍显示开启且没有提示

**🖥️ Windows**

- Windows：修复安装程序重新安装或覆盖时未提示退出运行中应用，导致卸载报错或覆盖失败

</details>

<details>
<summary><strong> ✨ 新增功能 </strong></summary>


</details>

<details>
<summary><strong> 🚀 优化改进 </strong></summary>


</details>
