// Optional macOS UserPromptSubmit filter. Never constructs a shell command.
// Only reject definite misses. The Node bridge remains the sole authority.
#import <Foundation/Foundation.h>
#include <spawn.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
static volatile sig_atomic_t group;
// Only the isolated diagnostic build emits fixed stages and monotonic times.
static uint64_t nowMs(void) {
    return clock_gettime_nsec_np(CLOCK_UPTIME_RAW) / 1000000;
}
#ifdef AF_GATE_TEST
#define TRACE(stage) dprintf(2, stage " %llu\n", (unsigned long long)nowMs())
#else
#define TRACE(stage) ((void)0)
#endif

static void skip(int sig) {
    signal(SIGALRM, SIG_IGN);
    if (group > 0) {
        kill(-group, SIGKILL);
        while (waitpid(group, NULL, 0) < 0 && errno == EINTR) {}
    }
#ifdef AF_GATE_TEST
    if (sig == SIGALRM) write(2, "alarm\n", 6);
#endif
    write(STDOUT_FILENO, "{}\n", 3);
    _exit(0);
}

int main(int argc, char **argv) {
    uint64_t deadline = nowMs() + 175;
    TRACE("main");
    int daily = argc == 4 && !strcmp(argv[3], "--daily");
    if ((!daily && argc != 3) || argv[1][0] != '/' || argv[2][0] != '/' ||
        (!daily && !getenv("AF_PILOT_CODEX"))) skip(0);
    signal(SIGPIPE, SIG_IGN);
    signal(SIGALRM, skip);
    struct itimerval budget = {{0, 0}, {0, 175000}};
    if (setitimer(ITIMER_REAL, &budget, NULL)) skip(0);
    @autoreleasepool {
        char input[65537], output[8192];
        ssize_t n;
        size_t size = 0;
        while ((n = read(0, input + size, sizeof(input) - size)) > 0)
            size += n;
        if (n || size == sizeof(input)) skip(0);
        NSData *data = [NSData dataWithBytes:input length:size];
        id event = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        if (![event isKindOfClass:NSDictionary.class]) skip(0);
        id text = event[@"prompt"];
        if (![text isKindOfClass:NSString.class] || [text length] > 4096) skip(0);
        BOOL candidate = NO;
        // Superset of evidence.ts extension initials and symbol triggers.
        for (NSString *hint in @[@".c", @".m", @".j", @".t", @".p", @".g",
                                 @".r", @".h", @"()", @"function", @"class",
                                 @"def", @"函数", @"类"])
            if ([text containsString:hint]) { candidate = YES; break; }
        if (!candidate) { TRACE("miss"); skip(0); }

        // Publish the process group before delivering any pending timeout.
        sigset_t alarmSet, original;
        sigemptyset(&alarmSet);
        sigaddset(&alarmSet, SIGALRM);
        if (sigprocmask(SIG_BLOCK, &alarmSet, &original)) skip(0);
        int in[2], out[2];
        posix_spawn_file_actions_t actions;
        posix_spawnattr_t attr;
        if (pipe(in) || pipe(out) || posix_spawn_file_actions_init(&actions) ||
            posix_spawn_file_actions_adddup2(&actions, in[0], 0) ||
            posix_spawn_file_actions_adddup2(&actions, out[1], 1) ||
            posix_spawn_file_actions_addinherit_np(&actions, 2) ||
            posix_spawnattr_init(&attr) ||
            posix_spawnattr_setsigmask(&attr, &original) ||
            posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_CLOEXEC_DEFAULT) ||
            posix_spawnattr_setpgroup(&attr, 0)) skip(0);
        char limit[32];
        snprintf(limit, sizeof(limit), "%llu", (unsigned long long)deadline);
        char *args[] = {argv[1], argv[2], "user-prompt-submit", "--host", "codex",
                        "--deadline-ms", limit,
#ifdef AF_GATE_TEST
                        "--trace-stages",
#endif
                        daily ? "--daily" : NULL, NULL};
        if (nowMs() >= deadline) { TRACE("late"); skip(0); }
        TRACE("spawn");
        pid_t pid;
        if (posix_spawn(&pid, args[0], &actions, &attr, args, environ)) skip(0);
        group = pid;
#ifdef AF_GATE_TEST
        dprintf(2, "group %d\n", pid);
#endif
        if (sigprocmask(SIG_SETMASK, &original, NULL)) skip(1);
        TRACE("spawned");
        close(in[0]);
        close(out[1]);
        for (size_t pos = 0; pos < size; pos += n) {
            n = write(in[1], input + pos, size - pos);
            if (n <= 0) skip(1);
        }
        close(in[1]);
        size = 0;
        while ((n = read(out[0], output + size, sizeof(output) - size)) > 0)
            size += n;
        if (n || !size || size == sizeof(output)) skip(1);
        // Keep the PID reserved until the watchdog is disarmed.
        siginfo_t info;
        if (waitid(P_PID, pid, &info, WEXITED | WNOWAIT)) skip(1);
        // Parse only a complete response. A truncated child write must not
        // become a partial hook output, even when the child exits zero.
        NSData *reply = [NSData dataWithBytes:output length:size];
        id parsed = [NSJSONSerialization JSONObjectWithData:reply options:0 error:nil];
        if (![parsed isKindOfClass:NSDictionary.class]) { TRACE("invalid"); skip(1); }
        if (info.si_code != CLD_EXITED || info.si_status != 0) {
            TRACE("childfailure");
            skip(1);
        }
        signal(SIGALRM, SIG_IGN);
        group = 0;
        int status;
        if (waitpid(pid, &status, 0) != pid || status) skip(0);
        if (nowMs() >= deadline) { TRACE("late"); skip(0); }
        TRACE("done");
        write(1, output, size);
    }
    return 0;
}
