# 控制网络访问

[English](../../docs/network.md) · **简体中文**

本页列出扩展可能发起的全部网络请求及各自的关闭方法，适用于离线机器或网络受限的环境。**扩展不发送遥测，也不上传你本人或你文件的任何信息。**

## 会访问网络的请求

| 请求                                       | 时机                                 | 避免方法                                                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 文件引用的 JSON Schema 与 SchemaStore 目录 | 编辑用到它们的 YAML 或 TOML 文件时   | 改用本地 schema 路径。关闭目录：YAML 设 `yaml.schemaStore.enable: false`，TOML 设 `"langToolkit.taplo": { "schema": { "catalogs": [] } }`；或用 `langToolkit.yaml.enabled` / `langToolkit.toml.enabled` 关闭服务器 |
| 上游的 TOML TextMate 语法                  | 后台检查，每周至多一次               | 把 `langToolkit.toml.grammarUpdate.enabled` 设为 `false`                                                                                                                                                           |
| uv 从 PyPI 拉取的 `debugpy`                | 第一次调试 Python 时，之后由 uv 缓存 | 不启动 Python 调试，或在联网时运行一次 `uv run --with debugpy python -c "import debugpy"`，让 uv 缓存下来                                                                                                          |

## 语法下载如何校验

下载的语法必须声明 `source.toml` 作用域，本地规则引用必须有效，并能为示例 TOML 提供高亮。扩展会先写入临时文件，再替换当前语法。自动检查失败后，扩展会在一周后重试。

使用镜像时，在用户设置中配置 `langToolkit.toml.grammarUpdate.url`。扩展目录只读时会继续使用当前语法。

要撤销之前的更新，先在用户设置中关闭自动更新，再运行 **Lang Toolkit: 恢复内置 TOML 语法** 并重载窗口。
