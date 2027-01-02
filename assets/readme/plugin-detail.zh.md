# DSH 引擎船坞（dsh-drydock）

**引擎的备用船坞：熄火时能靠岸，坏了能修，改错了能退。** 官方插件页负责把插件「装进来」；drydock 负责「装好之后」——装坏了能撤，引擎崩了能救。

![DSH Web 全部插件页：drydock 卡片展开，可见摘要、条目、更新源与卸载入口](all-plugins-zh.png)

**图 1** · 实拍：drydock 1.3.2 接管全部插件页，用户插件按组合包聚合成卡片，展开卡片即可看简介、条目、自选更新源与卸载入口。浅色/深色由宿主与主题决定，此图为液态玻璃主题、无壁纸的隔离实拍。

## 能做什么

- **独立救援工具链**：3081 启动器 / 兜底页与 3082 备份守护独立于引擎，引擎起不来也能检查、修复、启停。
- **更新前预演**：先在隔离环境把目标包装一遍、起一遍，通过才更新；失败可回滚。**预演不是沙箱：候选代码以当前用户权限运行。**
- **事务化卸载 / 回滚 / 撤销**：卸载前先给影响预览，并可在隔离环境预演卸载；备份、失败自动回滚，操作历史可一键撤销，启停组合可存为场景。
- **更新源信任模型 + provenance**：registry 权威、自定义源默认兜底；http 源明确标风险；下载目录安装必须对得上内容摘要与 provenance。
- **桌面版**：保留官方「插件」页，另有 drydock 侧边栏入口；委托模式下管插件、官方可选包、撤销与场景。

## 安装

```sh
dsh plugin --profile web add dsh-drydock
dsh web
```

桌面版、多版本通道与离线包见 [安装说明](https://github.com/nonentity303/dsh-drydock/blob/master/docs/INSTALL.md)。

## 安全边界与文档

drydock **只在本机工作**：服务只绑 `127.0.0.1`，无账号、无云端、无遥测；只读写当前 profile 的配置、依赖与 `$DSH_HOME/downloads/`，不读取、不打包、不上传凭据文件、API Key 或消息正文（自更新前的活跃 turn 探测是只读元数据例外）。**预演 `probe` 不是沙箱**，不隔离文件系统与进程权限。

完整说明：[能力总览](https://github.com/nonentity303/dsh-drydock/blob/master/docs/能力总览.md) · [使用手册](https://github.com/nonentity303/dsh-drydock/blob/master/docs/USAGE.md) · [安全边界](https://github.com/nonentity303/dsh-drydock/blob/master/docs/SECURITY.md) · [救援流程](https://github.com/nonentity303/dsh-drydock/blob/master/docs/RESCUE.md) · [中文 README](https://github.com/nonentity303/dsh-drydock/blob/master/README.md) · [English README](https://github.com/nonentity303/dsh-drydock/blob/master/README.en.md)

社区插件，非 DSH 官方包；MIT 许可。
