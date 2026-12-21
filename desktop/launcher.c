// A native entry point keeps the release signature embedded in the executable.
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(void) {
  char executable[PATH_MAX], resources[PATH_MAX], browsers[PATH_MAX];
  uint32_t size = sizeof executable;
  if (_NSGetExecutablePath(executable, &size) != 0) return 1;
  char *slash = strrchr(executable, '/');
  if (!slash) return 1;
  *slash = '\0';
  if (chdir(executable) || chdir("../Resources") || !getcwd(resources, sizeof resources)) return 1;
  if (snprintf(browsers, sizeof browsers, "%s/browsers", resources) >= PATH_MAX) return 1;
  if (setenv("PLAYWRIGHT_BROWSERS_PATH", browsers, 1) || setenv("CASEWRIGHT_DESKTOP", "1", 1)) return 1;
  execl("./node", "./node", "./main.js", NULL);
  return 1;
}
