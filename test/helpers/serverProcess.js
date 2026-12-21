const DEFAULT_MAX_STDERR_BYTES = 4096;
const TRUNCATED_SUFFIX = '\n...[truncated]';

export function linuxServerSkipReason(platform = process.platform) {
  return platform === 'linux'
    ? false
    : `Linux-only server integration test (src/server.js requires /proc, current platform: ${platform})`;
}

export function createBoundedTextBuffer(maxBytes = DEFAULT_MAX_STDERR_BYTES) {
  const limit = Math.max(TRUNCATED_SUFFIX.length + 1, Math.floor(Number(maxBytes) || DEFAULT_MAX_STDERR_BYTES));
  let text = '';
  let truncated = false;

  return {
    append(chunk) {
      if (truncated) return;
      const str = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (!str) return;
      const remaining = limit - text.length;
      if (str.length <= remaining) {
        text += str;
      } else {
        text += str.slice(0, remaining);
        truncated = true;
      }
    },
    format() {
      if (!text) return '';
      if (!truncated) return text.trim();
      const headBudget = Math.max(0, limit - TRUNCATED_SUFFIX.length);
      return `${text.slice(0, headBudget).trimEnd()}${TRUNCATED_SUFFIX}`;
    },
    get truncated() {
      return truncated;
    },
  };
}

function formatExitStatus(code, signal) {
  if (signal) return `signal ${signal}`;
  return `code ${code}`;
}

function waitForStreamEnd(stream, maxWaitMs) {
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('end', done);
      stream.off('close', done);
      resolve();
    };
    const timer = setTimeout(done, maxWaitMs);
    timer.unref?.();
    stream.once('end', done);
    stream.once('close', done);
  });
}

export function waitForServerReady(
  child,
  {
    readyText = 'listening',
    timeoutMs = 10_000,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
    stderrFlushMs = 150,
  } = {}
) {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.reject(
      new Error(`Server exited early with ${formatExitStatus(child.exitCode, child.signalCode)}`)
    );
  }

  const stderrBuf = createBoundedTextBuffer(maxStderrBytes);
  let stdoutTail = '';
  const tailMax = Math.max(readyText.length * 2, 256);

  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeout);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('exit', onExit);
      child.off('error', onError);
    };

    const failWithStderr = (baseMessage) => {
      const stderrText = stderrBuf.format();
      const detail = stderrText ? `\nstderr:\n${stderrText}` : '';
      reject(new Error(`${baseMessage}${detail}`));
    };

    const onStderr = (chunk) => {
      stderrBuf.append(chunk);
    };

    const onStdout = (chunk) => {
      stdoutTail += chunk.toString('utf8');
      if (stdoutTail.length > tailMax) {
        stdoutTail = stdoutTail.slice(-tailMax);
      }
      if (stdoutTail.includes(readyText)) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`Server failed to start: ${err.message}`));
    };

    const onExit = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.stdout?.off('data', onStdout);
      child.off('error', onError);
      // Keep stderr listener attached briefly so buffered crash output drains before rejecting.
      waitForStreamEnd(child.stderr, stderrFlushMs).then(() => {
        child.stderr?.off('data', onStderr);
        failWithStderr(`Server exited early with ${formatExitStatus(code, signal)}`);
      });
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      failWithStderr(`Server failed to start within ${timeoutMs}ms`);
    }, timeoutMs);

    child.stderr?.on('data', onStderr);
    child.stdout?.on('data', onStdout);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

export function stopChild(child, { signal = 'SIGTERM', timeoutMs = 5_000, killTimeoutMs = 1_000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null || child.pid == null) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let killTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      child.off('exit', finish);
      resolve();
    };

    child.once('exit', finish);

    try {
      child.kill(signal);
    } catch {
      finish();
      return;
    }

    if (child.exitCode !== null || child.signalCode !== null) {
      finish();
      return;
    }

    const termTimer = setTimeout(() => {
      if (settled) return;
      try {
        child.kill('SIGKILL');
      } catch {
        finish();
        return;
      }
      killTimer = setTimeout(finish, killTimeoutMs);
      killTimer.unref?.();
    }, timeoutMs);
    termTimer.unref?.();
  });
}
