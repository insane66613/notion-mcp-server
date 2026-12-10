using System;
using System.Threading;

namespace NotionAwkoy.ProtectedMutation.Qa;

internal static class ServiceBootstrapFixture
{
    public static int Main()
    {
        if (ServiceProgram.Main(new[] { "--console", "--force" }) != 64)
            throw new InvalidOperationException("CLI arguments must not enable SCM");
        bool ready = false;
        bool refused = false;
        try
        {
            ProtectedServiceBootstrap.RunAsync(() => ready = true, CancellationToken.None)
                .GetAwaiter().GetResult();
        }
        catch (InvalidOperationException error) when (
            error.Message == "native operator receipt unavailable")
        {
            refused = true;
        }
        if (!refused) throw new InvalidOperationException("unprovisioned receipt must refuse");
        if (ready) throw new InvalidOperationException("unprovisioned bootstrap announced ready");
        if (ServiceProgram.Main(Array.Empty<string>()) != 1)
            throw new InvalidOperationException("non-SCM process must be refused");
        Console.WriteLine("NATIVE_SCM_BOOTSTRAP_FIXTURE_PASS=4");
        return 0;
    }
}
