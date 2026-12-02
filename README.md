# 无源光路配线的闭环对测与分路接管

只模拟不承载网络事务的无源光路。编号与面向分别给出。装配代次 p1/p2 在本地端确认，远端 chooseAck 与 detent 处在不同阶段。相同 token 只有在 probe 源、目的、时段和方向都相符时才可双向关联。mount、park 表示实物占用及归还。 备用 RX 只能服务一条实接线路，t2 与 t3 的备用探测是分时进行。display1 和 display2 的备用尝试可从同一现况作不同分支。park 只确认所列那组实物端口的归还。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
