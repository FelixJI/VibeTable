using Microsoft.Win32.SafeHandles;
using VibeTable.Desktop.Services;

namespace VibeTable.Desktop.Tests;

[TestClass]
public sealed class UpdateOwnedProcessQuarantineTests
{
    [TestMethod]
    [DataRow(true)]
    [DataRow(false)]
    public async Task RetainsOwnershipUntilTerminationOrWaitProvesExit(bool proveByTermination)
    {
        using var handle = new SafeFileHandle(IntPtr.Zero, ownsHandle: false);
        using var group = new UpdateOwnedProcessGroup(
            "updated-package", new UpdateProcessIdentity(1234, DateTimeOffset.UnixEpoch), handle);
        var port = new DelayedExit(proveByTermination);
        var quarantine = new UpdateOwnedProcessQuarantine();
        Task retain = quarantine.RetainUntilEmptyAsync(group, port, DelayedExit.Budget);
        try
        {
            await port.SecondAttempt.Task.WaitAsync(TimeSpan.FromSeconds(10));
            Assert.IsFalse(handle.IsClosed, "An inconclusive termination and a failed wait must retain the handle.");
        }
        finally
        {
            port.AllowExit.TrySetResult();
        }
        await retain.WaitAsync(TimeSpan.FromSeconds(10));

        Assert.IsTrue(handle.IsClosed);
        Assert.IsTrue(port.Observed.All(call =>
            ReferenceEquals(call.Group, group) && call.Timeout == DelayedExit.Budget && !call.Token.CanBeCanceled));
        Assert.AreEqual(2, port.Terminations);
        Assert.AreEqual(proveByTermination ? 1 : 2, port.Waits);
    }

    private sealed class DelayedExit(bool proveByTermination)
        : IUpdateRecoveryProcessPort
    {
        internal static readonly TimeSpan Budget = TimeSpan.FromMilliseconds(50);
        internal TaskCompletionSource SecondAttempt { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal TaskCompletionSource AllowExit { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        internal int Terminations { get; private set; }
        internal int Waits { get; private set; }
        internal List<(UpdateOwnedProcessGroup Group, TimeSpan Timeout, CancellationToken Token)> Observed { get; } = [];

        public async Task<ExactProcessTermination> TerminateOwnedProcessGroupAsync(
            UpdateOwnedProcessGroup group, TimeSpan timeout, CancellationToken cancellationToken)
        {
            Observed.Add((group, timeout, cancellationToken));
            if (++Terminations == 1) return new ExactProcessTermination(true, false);
            SecondAttempt.TrySetResult();
            await AllowExit.Task;
            if (!proveByTermination) throw new IOException("Termination status unavailable.");
            return new ExactProcessTermination(true, true);
        }

        public Task<OwnedProcessGroupExit> WaitForOwnedProcessGroupExitAsync(
            UpdateOwnedProcessGroup group, TimeSpan timeout, CancellationToken cancellationToken)
        {
            Observed.Add((group, timeout, cancellationToken));
            if (++Waits == 1) throw new IOException("Group query temporarily unavailable.");
            return Task.FromResult(new OwnedProcessGroupExit(true));
        }

        public UpdateProcessIdentity Current() => throw new NotSupportedException();
        public UpdateOwnedProcessGroup StartUpdatedPackage(UpdateUpdatedPackageLaunch launch) => throw new NotSupportedException();
        public UpdateOwnedProcessGroup StartRollbackWorker(UpdateRollbackLaunch launch) => throw new NotSupportedException();
        public Task<ExactProcessExit> WaitForExactExitAsync(UpdateProcessIdentity process,
            TimeSpan timeout, CancellationToken cancellationToken) => throw new NotSupportedException();
        public void StartRestoredPackage(UpdateRestoredPackageLaunch launch) => throw new NotSupportedException();
    }
}
