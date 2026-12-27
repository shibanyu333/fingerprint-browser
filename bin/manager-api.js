export function managerRequest(port = process.env.PORT || '3131') {
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('端口必须是 1 至 65535 的整数');
  }
  const base = `http://127.0.0.1:${port}`;
  return async function request(route, method = 'GET', body) {
    let response;
    try {
      response = await fetch(base + route, {
        method,
        redirect: 'error',
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new Error(`访问 ${base} 失败，请确认管理端已启动且端口正确（${err.cause?.code || err.message}）`);
    }
    const data = await response.json().catch(() => null);
    const success = route === '/api/v1/user/list' ? data?.code === 0 : data?.ok === true;
    if (!response.ok || !success) {
      const error = new Error(data?.error || data?.message || data?.msg || `管理端响应异常（HTTP ${response.status}）`);
      if (!response.ok) error.httpStatus = response.status;
      throw error;
    }
    return data;
  };
}
