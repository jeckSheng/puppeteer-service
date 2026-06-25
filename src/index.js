const express = require('express');
const puppeteer = require('puppeteer');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

const app = express();
const PORT = process.env.PORT || 3000;

// HTTP 服务器实例
let httpServer = null;

// 并发控制
const MAX_CONCURRENT_REQUESTS = 10; // 最大并发请求数
let currentRequests = 0;

// 健康检查请求计数（简单防护）
let healthCheckRequests = 0;
const MAX_HEALTH_CHECK_CONCURRENT = 5;

// 中间件配置
app.use(helmet());
app.use(cors());
app.use(morgan('combined'));
app.use(express.json({ limit: '10mb' })); // 降低限制防止DoS
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// 并发控制中间件
app.use((req, res, next) => {
  if (req.path === '/convert') {
    if (currentRequests >= MAX_CONCURRENT_REQUESTS) {
      return res.status(429).json({
        error: 'Too many concurrent requests. Please try again later.',
        code: 'TOO_MANY_REQUESTS',
        currentRequests: currentRequests,
        maxRequests: MAX_CONCURRENT_REQUESTS
      });
    }
    currentRequests++;
    
    // 监听多个事件确保计数器正确减少
    const decrementCounter = () => {
      if (currentRequests > 0) {
        currentRequests--;
      }
    };
    
    let decremented = false;
    const safeDecrement = () => {
      if (!decremented) {
        decremented = true;
        decrementCounter();
      }
    };
    
    res.on('finish', safeDecrement);
    res.on('close', safeDecrement);
    res.on('error', safeDecrement);
  }
  next();
});

// 浏览器管理器
class BrowserManager {
  constructor() {
    this.browser = null;
    this.isRestarting = false;
    this.retryCount = 0;
    this.maxRetries = 3;
    this.restartPromise = null;
    this.options = {
      headless: 'new',
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--no-first-run',
        '--no-zygote',
        '--single-process'
        // 移除安全风险较高的选项
      ]
    };
  }

  async getBrowser() {
    // 如果正在重启，等待重启完成
    if (this.isRestarting && this.restartPromise) {
      await this.restartPromise;
    }

    // 如果浏览器实例不存在或已断开，创建新实例
    const browserProcess = this.browser ? this.browser.process() : null;
    if (!this.browser || !browserProcess || browserProcess.killed) {
      await this.launchBrowser();
    }

    return this.browser;
  }

  async launchBrowser() {
    try {
      console.log(`[BrowserManager] Launching browser...`);

      this.browser = await puppeteer.launch({
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || null,
        ...this.options
      });

      // 监听浏览器断开事件
      this.browser.on('disconnected', async () => {
        console.warn(`[BrowserManager] Browser disconnected`);
        this.browser = null;
        
        // 使页面池失效
        if (pagePool) {
          await pagePool.invalidateAllPages();
        }
        
        // 自动重启
        this.handleBrowserCrash();
      });

      // 监听进程错误（检查 process 是否存在）
      const browserProcess = this.browser.process();
      if (browserProcess) {
        browserProcess.once('error', (error) => {
          console.error(`[BrowserManager] Browser process error:`, error);
          this.handleBrowserCrash();
        });
      }

      this.retryCount = 0;
      console.log(`[BrowserManager] Browser launched successfully`);

    } catch (error) {
      console.error(`[BrowserManager] Failed to launch browser:`, error);
      throw error;
    }
  }

  async handleBrowserCrash() {
    // 防止并发重启
    if (this.isRestarting) return;

    this.isRestarting = true;
    this.restartPromise = this.performRestart();

    try {
      await this.restartPromise;
    } finally {
      this.isRestarting = false;
      this.restartPromise = null;
    }
  }

  async performRestart() {
    if (this.retryCount >= this.maxRetries) {
      console.error(`[BrowserManager] Max retries (${this.maxRetries}) exceeded`);
      throw new Error('Browser restart failed after maximum retries');
    }

    this.retryCount++;
    const delay = Math.min(1000 * Math.pow(2, this.retryCount), 5000); // 指数退避，最大5秒

    console.log(`[BrowserManager] Restart attempt ${this.retryCount}/${this.maxRetries} after ${delay}ms delay`);

    await new Promise(resolve => setTimeout(resolve, delay));

    try {
      // 清理旧实例
      if (this.browser) {
        try {
          await this.browser.close();
        } catch (error) {
          console.warn(`[BrowserManager] Error closing crashed browser:`, error.message);
        }
        this.browser = null;
      }

      // 启动新实例
      await this.launchBrowser();
      
      // 更新页面池的浏览器引用
      if (pagePool && this.browser) {
        pagePool.updateBrowser(this.browser);
      }

    } catch (error) {
      console.error(`[BrowserManager] Restart attempt ${this.retryCount} failed:`, error);

      if (this.retryCount < this.maxRetries) {
        return this.performRestart(); // 递归重试
      } else {
        throw error;
      }
    }
  }

  async close() {
    if (this.browser) {
      try {
        await this.browser.close();
      } catch (error) {
        console.warn(`[BrowserManager] Error closing browser:`, error.message);
      } finally {
        this.browser = null;
      }
    }
  }
}

// 页面池管理器
class PagePool {
  constructor(browser, options = {}) {
    this.browser = browser;
    this.options = {
      minSize: options.minSize || 2,
      maxSize: options.maxSize || 8,
      idleTimeout: options.idleTimeout || 30000, // 30秒
      maxUses: options.maxUses || 100, // 单页面最大使用次数
      healthCheck: options.healthCheck || true
    };

    this.availablePages = [];
    this.busyPages = new Set();
    this.pageInfo = new Map(); // page -> {lastUsed, useCount, created}
    this.healthCheckTimer = null; // 定时器引用
    this.isValid = true; // 页面池是否有效
  }

  // 更新浏览器实例
  updateBrowser(newBrowser) {
    console.log('[PagePool] Updating browser instance');
    this.browser = newBrowser;
    this.invalidateAllPages();
  }

  // 使所有页面失效
  async invalidateAllPages() {
    console.log('[PagePool] Invalidating all pages due to browser restart');
    
    // 关闭所有现有页面
    const allPages = [...this.availablePages, ...this.busyPages];
    for (const page of allPages) {
      await this.safeClosePage(page);
    }
    
    this.availablePages = [];
    this.busyPages.clear();
    this.pageInfo.clear();
    
    console.log('[PagePool] All pages invalidated');
  }

  async initialize() {
    console.log(`[PagePool] Initializing with minSize: ${this.options.minSize}`);

    // 预创建最小数量的页面
    console.log(`[PagePool] Pre-creating ${this.options.minSize} pages...`);
    for (let i = 0; i < this.options.minSize; i++) {
      try {
        const page = await this.browser.newPage();
        this.pageInfo.set(page, {
          created: Date.now(),
          lastUsed: Date.now(),
          useCount: 0
        });
        this.availablePages.push(page);
        console.log(`[PagePool] Pre-created page ${i + 1}/${this.options.minSize}`);
      } catch (error) {
        console.error(`[PagePool] Failed to pre-create page ${i + 1}:`, error);
        // 继续尝试创建其他页面
      }
    }
    console.log(`[PagePool] Pre-creation complete. Available pages: ${this.availablePages.length}`);

    // 启动健康检查定时器
    if (this.options.healthCheck) {
      this.startHealthCheck();
    }
  }

  async getPage(timeout = 30000) {
    // 使用 AbortController 模式避免资源泄漏
    let timeoutId;
    let isTimedOut = false;
    
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        isTimedOut = true;
        reject(new Error('Get page timeout'));
      }, timeout);
    });

    try {
      const page = await Promise.race([
        this._getPageInternal(() => isTimedOut),
        timeoutPromise
      ]);
      
      clearTimeout(timeoutId);
      return page;
    } catch (error) {
      clearTimeout(timeoutId);
      throw error;
    }
  }

  async _getPageInternal(isAborted) {
    // 1. 清理过期页面
    await this.cleanupExpiredPages();
    
    // 检查是否已超时
    if (isAborted && isAborted()) {
      throw new Error('Operation aborted');
    }

    // 2. 尝试从池中获取页面
    let page = this.availablePages.pop();

    if (page) {
      // 检查页面是否健康
      if (await this.isPageHealthy(page)) {
        this.busyPages.add(page);
        this.updatePageInfo(page);
        console.log(`[PagePool] Reusing page from pool. Available: ${this.availablePages.length}, Busy: ${this.busyPages.size}`);
        return page;
      } else {
        // 页面不健康，关闭并从池中移除
        await this.safeClosePage(page);
        this.pageInfo.delete(page);
      }
    }
    
    // 再次检查是否已超时
    if (isAborted && isAborted()) {
      throw new Error('Operation aborted');
    }

    // 3. 创建新页面
    try {
      page = await this.browser.newPage();
      
      // 创建后再检查是否超时（避免泄漏）
      if (isAborted && isAborted()) {
        console.warn('[PagePool] Page created but operation timed out, closing page');
        await this.safeClosePage(page);
        throw new Error('Operation aborted after page creation');
      }
      
      this.pageInfo.set(page, {
        created: Date.now(),
        lastUsed: Date.now(),
        useCount: 1
      });

      this.busyPages.add(page);
      console.log(`[PagePool] Created new page. Available: ${this.availablePages.length}, Busy: ${this.busyPages.size}`);
      return page;

    } catch (error) {
      console.error(`[PagePool] Failed to create new page:`, error);
      throw error;
    }
  }

  async releasePage(page) {
    if (!this.busyPages.has(page)) {
      return; // 页面不在忙碌列表中
    }

    this.busyPages.delete(page);

    try {
      // 重置页面状态
      await this.resetPage(page);

      // 检查是否超过最大使用次数
      const info = this.pageInfo.get(page);
      if (info && info.useCount >= this.options.maxUses) {
        console.log(`[PagePool] Page reached max uses (${this.options.maxUses}), closing`);
        await this.safeClosePage(page);
        this.pageInfo.delete(page);
        return;
      }

      // 检查池是否已满
      if (this.availablePages.length < this.options.maxSize) {
        this.availablePages.push(page);
        console.log(`[PagePool] Page returned to pool. Available: ${this.availablePages.length}, Busy: ${this.busyPages.size}`);
      } else {
        // 池已满，关闭页面
        await this.safeClosePage(page);
        this.pageInfo.delete(page);
        console.log(`[PagePool] Pool full, closed page. Available: ${this.availablePages.length}, Busy: ${this.busyPages.size}`);
      }

    } catch (error) {
      console.error(`[PagePool] Error releasing page:`, error);
      // 发生错误时关闭页面
      await this.safeClosePage(page);
      this.pageInfo.delete(page);
    }
  }

  async resetPage(page) {
    try {
      // 清除cookies
      const cookies = await page.cookies();
      if (cookies.length > 0) {
        await page.deleteCookie(...cookies);
      }

      // 清除localStorage和sessionStorage（检查是否可用）
      await page.evaluate(() => {
        try {
          if (typeof localStorage !== 'undefined') localStorage.clear();
          if (typeof sessionStorage !== 'undefined') sessionStorage.clear();
        } catch (e) {
          // 忽略存储访问错误
        }
      });

      // 重置视口为默认值（使用常见的宽度）
      await page.setViewport({ width: 828, height: 1080, deviceScaleFactor: 2 });

    } catch (error) {
      console.warn(`[PagePool] Error resetting page:`, error.message);
    }
  }

  async isPageHealthy(page) {
    try {
      if (!page || page.isClosed()) {
        return false;
      }

      // 简单的健康检查：尝试获取页面标题
      await page.title();
      return true;

    } catch (error) {
      console.warn(`[PagePool] Page health check failed:`, error.message);
      return false;
    }
  }

  updatePageInfo(page) {
    const info = this.pageInfo.get(page);
    if (info) {
      info.lastUsed = Date.now();
      info.useCount++;
    }
  }

  async cleanupExpiredPages() {
    const now = Date.now();
    const expiredPages = [];

    for (const page of this.availablePages) {
      const info = this.pageInfo.get(page);
      if (!info) continue;

      // 检查是否超过空闲时间
      if (now - info.lastUsed > this.options.idleTimeout) {
        expiredPages.push(page);
      }
    }

    for (const page of expiredPages) {
      const index = this.availablePages.indexOf(page);
      if (index > -1) {
        this.availablePages.splice(index, 1);
      }
      await this.safeClosePage(page);
      this.pageInfo.delete(page);
    }

    if (expiredPages.length > 0) {
      console.log(`[PagePool] Cleaned up ${expiredPages.length} expired pages`);
    }
  }

  startHealthCheck() {
    // 清除旧的定时器（如果存在）
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
    }

    // 每60秒检查一次（优化频率）
    this.healthCheckTimer = setInterval(async () => {
      try {
        await this.cleanupExpiredPages();

        // 确保最小页面数
        const targetCount = Math.max(this.options.minSize, this.busyPages.size + 2);
        const currentCount = this.availablePages.length + this.busyPages.size;

        if (currentCount < targetCount) {
          const needed = targetCount - currentCount;
          console.log(`[PagePool] Creating ${needed} pages to maintain minimum pool size`);

          for (let i = 0; i < needed; i++) {
            try {
              const page = await this.browser.newPage();
              this.pageInfo.set(page, {
                created: Date.now(),
                lastUsed: Date.now(),
                useCount: 0
              });
              this.availablePages.push(page);
            } catch (error) {
              console.error(`[PagePool] Failed to create page during health check:`, error);
              break;
            }
          }
        }

      } catch (error) {
        console.error(`[PagePool] Health check error:`, error);
      }
    }, 60000); // 每60秒检查一次
  }

  async safeClosePage(page) {
    try {
      if (page && !page.isClosed()) {
        await page.close();
      }
    } catch (error) {
      console.warn(`[PagePool] Error closing page:`, error.message);
    }
  }

  async close() {
    // 清除定时器
    if (this.healthCheckTimer) {
      clearInterval(this.healthCheckTimer);
      this.healthCheckTimer = null;
      console.log(`[PagePool] Health check timer cleared`);
    }

    // 关闭所有页面
    const allPages = [...this.availablePages, ...this.busyPages];

    for (const page of allPages) {
      await this.safeClosePage(page);
    }

    this.availablePages = [];
    this.busyPages.clear();
    this.pageInfo.clear();

    console.log(`[PagePool] All pages closed`);
  }
}

// 全局管理器实例
const browserManager = new BrowserManager();
let pagePool = null;

// 健康检查接口 - 增强版
app.get('/health', async (req, res) => {
  // 简单的并发控制
  if (healthCheckRequests >= MAX_HEALTH_CHECK_CONCURRENT) {
    return res.status(429).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      error: 'Too many health check requests',
      code: 'TOO_MANY_HEALTH_CHECKS'
    });
  }
  
  healthCheckRequests++;
  
  const decrementHealthCheck = () => {
    if (healthCheckRequests > 0) healthCheckRequests--;
  };
  
  let decremented = false;
  const safeDecrement = () => {
    if (!decremented) {
      decremented = true;
      decrementHealthCheck();
    }
  };
  
  res.on('finish', safeDecrement);
  res.on('close', safeDecrement);
  res.on('error', safeDecrement);
  
  try {
    const browser = await browserManager.getBrowser();

    const browserProcess = browser ? browser.process() : null;
    const browserActive = browser !== null && browserProcess && !browserProcess.killed;
    
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      browserActive: browserActive,
      browserVersion: await browser.version().catch(() => 'Unknown'),
      pageStats: pagePool ? {
        available: pagePool.availablePages.length,
        busy: pagePool.busyPages.size,
        total: pagePool.availablePages.length + pagePool.busyPages.size
      } : null,
      memoryUsage: process.memoryUsage(),
      uptime: process.uptime()
    });
  } catch (error) {
    res.status(503).json({
      status: 'error',
      timestamp: new Date().toISOString(),
      browserActive: false,
      error: error.message
    });
  }
});

// HTML转图片接口
app.post('/convert', async (req, res) => {
  const startTime = Date.now();
  let page = null;

  try {
    const {
      html,
      width = 828,
      height = 0,
      format = 'png',
      quality = 100,
      scale = 2,
      output = 'base64',
      fullPage = false, // 默认 false，因为使用精确 viewport 控制
      delay = 0,
      waitUntil = 'domcontentloaded' // 等待策略：domcontentloaded, load, networkidle0, networkidle2
    } = req.body;

    // 验证参数
    if (!html) {
      return res.status(400).json({
        error: 'HTML content is required',
        code: 'MISSING_HTML'
      });
    }
    
    // 验证 HTML 长度（防止DoS）
    if (typeof html !== 'string' || html.length > 5 * 1024 * 1024) {
      return res.status(400).json({
        error: 'HTML content too large. Maximum 5MB',
        code: 'HTML_TOO_LARGE'
      });
    }

    // 验证输出格式
    if (!['base64', 'binary', 'buffer'].includes(output)) {
      return res.status(400).json({
        error: 'Invalid output format. Must be: base64, binary, or buffer',
        code: 'INVALID_OUTPUT_FORMAT'
      });
    }

    // 验证图片格式
    if (!['png', 'jpeg', 'webp'].includes(format)) {
      return res.status(400).json({
        error: 'Invalid image format. Must be: png, jpeg, or webp',
        code: 'INVALID_FORMAT'
      });
    }
    
    // 验证数值参数范围
    const parsedWidth = parseInt(width);
    if (isNaN(parsedWidth) || parsedWidth < 1 || parsedWidth > 10000) {
      return res.status(400).json({
        error: 'Width must be between 1 and 10000 pixels',
        code: 'INVALID_WIDTH'
      });
    }
    
    const parsedHeight = parseInt(height);
    if (isNaN(parsedHeight) || parsedHeight < 0 || parsedHeight > 10000) {
      return res.status(400).json({
        error: 'Height must be between 0 and 10000 pixels',
        code: 'INVALID_HEIGHT'
      });
    }
    
    const parsedQuality = parseInt(quality);
    if (isNaN(parsedQuality) || parsedQuality < 1 || parsedQuality > 100) {
      return res.status(400).json({
        error: 'Quality must be between 1 and 100',
        code: 'INVALID_QUALITY'
      });
    }
    
    const parsedScale = parseFloat(scale);
    if (isNaN(parsedScale) || parsedScale < 0.1 || parsedScale > 5) {
      return res.status(400).json({
        error: 'Scale must be between 0.1 and 5',
        code: 'INVALID_SCALE'
      });
    }
    
    const parsedDelay = parseInt(delay);
    if (isNaN(parsedDelay) || parsedDelay < 0 || parsedDelay > 30000) {
      return res.status(400).json({
        error: 'Delay must be between 0 and 30000 milliseconds',
        code: 'INVALID_DELAY'
      });
    }
    
    // 验证 waitUntil 策略
    const validWaitStrategies = ['domcontentloaded', 'load', 'networkidle0', 'networkidle2'];
    if (!validWaitStrategies.includes(waitUntil)) {
      return res.status(400).json({
        error: 'Invalid waitUntil strategy. Must be: domcontentloaded, load, networkidle0, or networkidle2',
        code: 'INVALID_WAIT_STRATEGY'
      });
    }

    console.log(`[${new Date().toISOString()}] Starting conversion - Width: ${width}, Format: ${format}, Output: ${output}`);

    // 使用页面池管理器
    page = await pagePool.getPage();
    if (!page) {
      throw new Error('Failed to get page from pool');
    }

    // 1️⃣ 先设置基础视口（只设宽度，高度稍后计算）
    await page.setViewport({
      width: Math.max(1, parseInt(width) || 828),
      height: 1, // 临时
      deviceScaleFactor: parseFloat(scale) || 2
    });

    // 2. 渲染 HTML（使用用户指定的等待策略）
    await page.setContent(html, { 
      waitUntil: waitUntil, 
      timeout: 30000 
    });
    
    // 等待额外的延迟时间（如果指定）
    if (parsedDelay > 0) {
      await new Promise(resolve => setTimeout(resolve, parsedDelay));
    }

    // 3. 动态计算高度（确保 >=1）
    if (height <= 0) {
      const contentHeight = await page.evaluate(() => {
        return Math.max(
          document.body.scrollHeight,
          document.body.offsetHeight,
          document.documentElement.clientHeight,
          document.documentElement.scrollHeight,
          document.documentElement.offsetHeight,
          1 // ✅ 保底
        );
      });
      const finalHeight = contentHeight + 10; // padding
      await page.setViewport({
        width: Math.max(1, parseInt(width) || 828),
        height: Math.max(1, finalHeight), // ✅ 强制 >=1
        deviceScaleFactor: parseFloat(scale) || 2
      });
    } else {
      // 4. 指定高度（也确保 >=1）
      await page.setViewport({
        width: Math.max(1, parseInt(width) || 828),
        height: Math.max(1, parseInt(height)), // ✅
        deviceScaleFactor: parseFloat(scale) || 2
      });
    }

    // 5️⃣ 截图选项
    const screenshotOptions = {
      type: format,
      fullPage: false, // ✅ 强制 false，因为我们已设置精确 viewport
      timeout: 30000 // 截图超时30秒
    };

    // 质量参数
    if (format === 'jpeg' || format === 'webp') {
      screenshotOptions.quality = parseInt(quality);
    }

    // 注意：当 height > 0 时，我们也可以用 clip，但非必须
    // 因为我们已通过 setViewport 限制了高度，fullPage: false 即可
    // 截图
    const screenshot = await page.screenshot(screenshotOptions);

    // 将页面返回到池中
    await pagePool.releasePage(page);
    page = null;

    const duration = Date.now() - startTime;
    console.log(`[${new Date().toISOString()}] Conversion completed in ${duration}ms`);

    // 根据输出类型返回结果
    if (output === 'base64') {
      const base64Image = screenshot.toString('base64');
      res.json({
        success: true,
        data: base64Image,
        format: format,
        size: screenshot.length,
        duration: duration,
        mimeType: `image/${format}`
      });
    } else if (output === 'binary') {
      res.set({
        'Content-Type': `image/${format}`,
        'Content-Length': screenshot.length,
        'X-Processing-Time': `${duration}ms`
      });
      res.send(screenshot);
    } else if (output === 'buffer') {
      res.json({
        success: true,
        data: Array.from(screenshot),
        format: format,
        size: screenshot.length,
        duration: duration
      });
    }

  } catch (error) {
    console.error(`[${new Date().toISOString()}] Conversion error:`, error);

    // 确保页面被释放（即使出错也返回到池中）
    if (page) {
      try {
        await pagePool.releasePage(page);
      } catch (releaseError) {
        console.error('Error releasing page to pool:', releaseError);
      }
      page = null;
    }

    res.status(500).json({
      error: error.message,
      code: 'CONVERSION_ERROR',
      duration: Date.now() - startTime
    });
  }
});

// 404 处理
app.use((req, res) => {
  res.status(404).json({
    error: 'Endpoint not found',
    code: 'NOT_FOUND'
  });
});

// 错误处理中间件
app.use((err, req, res, next) => {
  console.error('Unhandled error:', err);
  res.status(500).json({
    error: err.message || 'Internal server error',
    code: 'INTERNAL_ERROR'
  });
});

// 初始化服务
async function initializeService() {
  try {
    console.log(`[${new Date().toISOString()}] Initializing Puppeteer HTML to Image Service...`);

    // 1. 初始化浏览器管理器
    await browserManager.getBrowser();
    console.log(`[${new Date().toISOString()}] Browser manager initialized`);

    // 2. 初始化页面池
    const browser = await browserManager.getBrowser();
    pagePool = new PagePool(browser, {
      minSize: 2,
      maxSize: 8,
      idleTimeout: 30000,
      maxUses: 100,
      healthCheck: true
    });

    await pagePool.initialize();
    console.log(`[${new Date().toISOString()}] Page pool initialized`);

    console.log(`[${new Date().toISOString()}] Service initialization complete`);

  } catch (error) {
    console.error(`[${new Date().toISOString()}] Failed to initialize service:`, error);
    process.exit(1);
  }
}

// 优雅关闭
async function gracefulShutdown() {
  console.log(`[${new Date().toISOString()}] Graceful shutdown initiated...`);

  try {
    // 1. 停止接受新连接
    if (httpServer) {
      console.log(`[${new Date().toISOString()}] Closing HTTP server...`);
      await new Promise((resolve) => {
        httpServer.close((err) => {
          if (err) {
            console.error(`[${new Date().toISOString()}] Error closing HTTP server:`, err);
          }
          resolve();
        });
      });
      console.log(`[${new Date().toISOString()}] HTTP server closed`);
    }

    // 2. 关闭页面池
    if (pagePool) {
      console.log(`[${new Date().toISOString()}] Closing page pool...`);
      await pagePool.close();
      pagePool = null;
      console.log(`[${new Date().toISOString()}] Page pool closed`);
    }

    // 3. 关闭浏览器管理器
    console.log(`[${new Date().toISOString()}] Closing browser manager...`);
    await browserManager.close();
    console.log(`[${new Date().toISOString()}] Browser manager closed`);

  } catch (error) {
    console.error(`[${new Date().toISOString()}] Error during shutdown:`, error);
  } finally {
    process.exit(0);
  }
}

// 注册关闭事件监听器
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);
process.on('uncaughtException', (error) => {
  console.error(`[${new Date().toISOString()}] Uncaught exception:`, error);
  gracefulShutdown();
});
process.on('unhandledRejection', (reason, promise) => {
  console.error(`[${new Date().toISOString()}] Unhandled rejection at:`, promise, 'reason:', reason);
  gracefulShutdown();
});

// 启动服务
async function startService() {
  console.log(`[${new Date().toISOString()}] Starting service initialization...`);

  // 初始化服务
  await initializeService();

  // 启动HTTP服务器
  httpServer = app.listen(PORT, () => {
    console.log(`[${new Date().toISOString()}] 🚀 Puppeteer HTML to Image Service running on port ${PORT}`);
    console.log(`[${new Date().toISOString()}] 📊 Health check: http://localhost:${PORT}/health`);
    console.log(`[${new Date().toISOString()}] 🖼️  Convert endpoint: POST http://localhost:${PORT}/convert`);
    console.log(`[${new Date().toISOString()}] 📋 Page pool config: min=2, max=8, idle=30s`);
    console.log(`[${new Date().toISOString()}] ✅ Service ready for requests`);
  });
}

// 启动服务
startService().catch(error => {
  console.error(`[${new Date().toISOString()}] Failed to start service:`, error);
  process.exit(1);
});
