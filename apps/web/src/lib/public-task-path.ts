export function isPublicTaskPath(pathname: string): boolean {
  return pathname === "/RunTask" || /^\/RunTask\/[^/]+\/[^/]+\/?$/.test(pathname);
}
