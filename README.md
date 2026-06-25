# Puppeteer HTML to Image Service

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

基于 Puppeteer 的 HTML 转图片 HTTP API 服务，用于替代 wkhtmltoimage。

## 功能特性

- ✅ HTTP API 接口，接收 HTML 内容返回图片
- ✅ 支持多种输出格式：PNG、JPEG、WebP
- ✅ 支持 base64、binary、buffer 三种输出模式
- ✅ 支持自定义宽度、高度、缩放比例
- ✅ 浏览器实例复用，性能优化
- ✅ Docker 容器化部署
- ✅ 健康检查接口
- ✅ 完整的错误处理和日志

## 快速开始

### 方式一：使用 Docker Compose（推荐）

```bash
# 构建并启动服务
docker-compose up -d --build

# 查看日志
docker-compose logs -f

# 停止服务
docker-compose down
```

### 方式二：本地开发

```bash
# 安装依赖
npm install

# 启动服务
npm start

# 开发模式（自动重启）
npm run dev
```

## API 接口文档

### 1. 健康检查

```bash
GET /health
```

**响应示例：**
```json
{
  "status": "ok",
  "timestamp": "2025-01-28T10:00:00.000Z",
  "browserActive": true
}
```

### 2. HTML 转图片（单个）

```bash
POST /convert
Content-Type: application/json
```

**请求参数：**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| html | string | 是 | - | HTML 内容 |
| width | number | 否 | 828 | 图片宽度（像素，1-10000） |
| height | number | 否 | 0 | 图片高度（0表示自适应，0-10000） |
| format | string | 否 | png | 图片格式：png/jpeg/webp |
| quality | number | 否 | 100 | 图片质量（1-100，仅jpeg/webp） |
| scale | number | 否 | 2 | 设备缩放比例（0.1-5） |
| output | string | 否 | base64 | 输出模式：base64/binary/buffer |
| fullPage | boolean | 否 | false | 是否截取整页 |
| delay | number | 否 | 0 | 渲染延迟（毫秒，0-30000） |
| waitUntil | string | 否 | domcontentloaded | 等待策略：domcontentloaded/load/networkidle0/networkidle2 |

**waitUntil 等待策略说明：**

- `domcontentloaded`：等待 DOMContentLoaded 事件触发（推荐，速度快）
- `load`：等待 load 事件触发（包括所有资源如图片、样式表）
- `networkidle0`：等待至少500ms内没有网络连接（最严格，可能超时）
- `networkidle2`：等待至少500ms内网络连接不超过2个（较严格）

💡 **建议**：
- 简单HTML使用 `domcontentloaded`（默认）
- 包含外部资源使用 `load`
- 复杂异步内容使用 `networkidle2`
- 避免使用 `networkidle0`，容易超时

**请求示例（base64 输出）：**

```bash
curl -X POST http://localhost:3000/convert \
  -H "Content-Type: application/json" \
  -d '{
    "html": "<html><body><h1>Hello World</h1></body></html>",
    "width": 828,
    "format": "png",
    "output": "base64"
  }'
```

**响应示例（base64）：**
```json
{
  "success": true,
  "data": "iVBORw0KGgoAAAANSUhEUgAA...",
  "format": "png",
  "size": 12345,
  "duration": 523,
  "mimeType": "image/png"
}
```

**请求示例（binary 输出）：**

```bash
curl -X POST http://localhost:3000/convert \
  -H "Content-Type: application/json" \
  -d '{
    "html": "<html><body><h1>Hello World</h1></body></html>",
    "output": "binary"
  }' \
  --output image.png
```

## PHP 调用示例

### 原有代码替换方案

```php
<?php

namespace app\services;

use think\Log;

/**
 * Notes: Puppeteer服务类
 * @Desc: 用于将HTML内容转换为图片
 * @User:
 * @Date:
 */
class PuppeteerService extends BaseService
{
    /**
     * @var string $puppeteerUrl Puppeteer服务地址
     * 
     * 
     * 服务运行在 docker 容器中 3000 端口
     * hosts 配置项中配置了 127.0.0.1 puppeteer-service.com 的解析规则
     * 
     * 
    */
    protected $puppeteerUrl = 'http://puppeteer-service.com:3000/convert';

    /**
     * Notes: 将HTML内容转换为图片
     * @param string $htmlContent HTML内容
     * @param int $width 图片宽度，默认828
     * @param int $height 图片高度，默认0  程序会更加 html 的高度自动计算
     * @param string $format 图片格式，支持png、jpeg、webp，默认png
     * @return string|false 成功返回文件路径，失败返回false或空字符串
     */
    public function convertHtmlToImage($htmlContent, $width = 828, $height = 0, $format = 'png')
    {
        if (empty($htmlContent)) {
            Log::write(['title' => 'htmlToImageMobile_puppeteer_error', 'reason' => 'htmlContent is empty'], 'error');
            return '';
        }

        Log::write([
            'title' => 'htmlToImageMobile_puppeteer_start',
            'htmlContent_length' => strlen($htmlContent),
            'width' => $width,
            'format' => $format
        ], 'error');

        $cacheDir = UPLOAD_PATH . 'tmp/';
        if (!file_exists($cacheDir)) {
            mkdir($cacheDir, 0755, true);
        }

        $fileName = uniqid('puppeteer_', true) . '.' . $format;
        $cacheFile = $cacheDir . $fileName;

        // 构造请求数据
        $requestData = [
            'html' => $htmlContent,
            'width' => (int)$width,  // 宽度
            'height' => (int)$height, // 高度 0 表示自动
            'format' => in_array($format, ['png', 'jpeg', 'webp']) ? $format : 'png',
            'quality' => 90, // 质量 1-100
            'scale' => 2, // 缩放
            'output' => 'binary', // binary | base64
            'fullPage' => false, // 是否全屏截图
            'delay' => 1000 // 延迟时间
        ];

        // 安全编码 JSON
        $jsonPayload = json_encode($requestData, JSON_UNESCAPED_UNICODE | JSON_HEX_TAG | JSON_HEX_AMP | JSON_HEX_APOS | JSON_HEX_QUOT);
        if ($jsonPayload === false) {
            Log::write(['title' => 'JSON encode failed', 'error' => json_last_error_msg()], 'error');
            return '';
        }

        // 发送请求（允许接收 500 响应体）
        $ch = curl_init();
        curl_setopt_array($ch, [
            CURLOPT_URL => $this->puppeteerUrl,
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $jsonPayload,
            CURLOPT_HTTPHEADER => [
                'Content-Type: application/json',
                'Content-Length: ' . strlen($jsonPayload)
            ],
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 45,
            CURLOPT_HEADER => false,
            CURLOPT_FAILONERROR => false // 关键：获取 500 的响应内容
        ]);

        $response = curl_exec($ch);
        $httpCode = curl_getinfo($ch, CURLINFO_HTTP_CODE);
        $curlError = curl_error($ch);
        curl_close($ch);

        // 如果 500，记录响应体（极可能有错误信息！）
        if ($httpCode >= 500) {
            Log::write([
                'title' => 'puppeteer_500_response_body',
                'httpCode' => $httpCode,
                'response_body' => is_string($response) ? $response : 'not string',
                'curlError' => $curlError
            ], 'error');
            return '';
        }

        // ✅ 可选：简单验证是否为图片（检查文件头）
        $valid = false;
        if ($format === 'png') {
            $valid = strpos($response, "\x89PNG\r\n\x1a\n") === 0;
        } elseif ($format === 'jpeg') {
            $valid = strpos($response, "\xFF\xD8\xFF") === 0;
        } elseif ($format === 'webp') {
            $valid = strpos($response, "RIFF") === 0 && strpos($response, "WEBP", 8) === 8;
        } else {
            $valid = true; // 未知格式，跳过验证
        }

        if (!$valid) {
            Log::write([
                'title' => 'htmlToImageMobile_puppeteer_invalid_image_header',
                'format' => $format,
                'firstBytes' => bin2hex(substr($response, 0, 16))
            ], 'error');
            return '';
        }

        // ✅ 保存二进制数据到文件
        if (file_put_contents($cacheFile, $response) === false) {
            Log::write([
                'title' => 'htmlToImageMobile_puppeteer_save_failed',
                'cacheFile' => $cacheFile
            ], 'error');
            return '';
        }

        if (!file_exists($cacheFile) || filesize($cacheFile) === 0) {
            Log::write([
                'title' => 'htmlToImageMobile_puppeteer_file_empty',
                'cacheFile' => $cacheFile
            ], 'error');
            return '';
        }

        Log::write([
            'title' => 'htmlToImageMobile_puppeteer_success_binary',
            'filePath' => 'upload/tmp/' . $fileName,
            'fileSize' => filesize($cacheFile),
            'format' => $format
        ], 'error');

        return 'upload/tmp/' . $fileName;
    }

    /**
     * Notes: 设置Puppeteer服务地址
     * @param string $url 服务地址
     * @return $this
     */
    public function setPuppeteerUrl($url)
    {
        $this->puppeteerUrl = $url;
        return $this;
    }
}
```

## 服务管理

### 使用 Docker Compose

```bash
# 启动服务
docker-compose up -d

# 重启服务
docker-compose restart

# 停止服务
docker-compose stop

# 查看日志
docker-compose logs -f

# 查看状态
docker-compose ps

# 完全删除（包括容器和镜像）
docker-compose down --rmi all
```

## 性能优化建议

1. **浏览器实例复用**：服务启动后会保持一个浏览器实例，避免重复启动开销
2. **资源限制**：建议设置内存限制（1GB）和 CPU 限制
3. **并发控制**：如需高并发，建议使用负载均衡部署多个实例
4. **延迟参数**：根据实际 HTML 复杂度调整 `delay` 参数

## 故障排查

### 1. 服务无法启动

检查端口占用：
```bash
lsof -i :3000
```

查看容器日志：
```bash
docker-compose logs puppeteer-service
```

### 2. 图片生成失败

- 检查 HTML 内容是否有效
- 检查是否有外部资源加载超时
- 增加 `delay` 参数等待渲染完成
- 查看服务日志获取详细错误

### 3. 内存不足

调整 docker-compose.yml 中的内存限制：
```yaml
mem_limit: 2g  # 增加到2GB
```

## 与 wkhtmltoimage 对比

| 特性 | wkhtmltoimage | Puppeteer |
|------|---------------|-----------|
| 浏览器引擎 | WebKit（旧版） | Chromium（最新） |
| CSS 支持 | 部分支持 | 完整支持 CSS3 |
| JavaScript | 有限支持 | 完整支持 |
| 字体渲染 | 一般 | 优秀 |
| 性能 | 较快 | 稍慢但可优化 |
| 部署复杂度 | 需要系统依赖 | 容器化简单 |
| API 方式 | 命令行 | HTTP API |
| 维护状态 | 不再维护 | 活跃维护 |

## 环境要求

- Node.js 18+
- Docker 20.10+
- Docker Compose 2.0+

## License

MIT
