# Horizon vehicle physics

Horizon uses the headless core from the official DrivePhysicsLab 0.2.0-rc.2 release. Its Rapier WASM world integrates each chassis, and the SDK calculates wheel suspension, anti-roll, combined tyre slip, drivetrain force distribution, and aero loads. The game advances physics at 120 Hz and interpolates the chassis and all four wheels for Three.js. The game's local vehicle frame points forward along +Z. The adapter rotates it by 180 degrees around +Y to match the SDK's −Z frame.

Each simulated car owns a Rapier collision world with a moving window of height samples from Horizon's graded road and terrain surface. The window retains overlapping tiles during a move. Nearby buildings, barriers, vegetation, and authored city pavement meshes enter this world as static colliders. The bridge road follows the graded terrain, while separate elevated decks can be registered as driveable meshes. The SDK enables continuous collision detection for the chassis. Horizon's traffic, race ghosting, pair-contact rules, and breakable props still select gameplay contacts. Vehicle-pair impulses act on the same Rapier bodies.

## Car tuning

The vehicle catalog lives in `src/vehicle/carspecs.js`. Steering, engine power and torque curves, redline, gearing, braking, aero and suspension are mapped in `src/vehicle/drivephysics-config.js`. Wheelbase and front and rear track widths come from the car's style, together with wheel radii and chassis dimensions.

Existing specs can override `peakTorque` in N·m, `CdA` and `ClA` in m², `ratios`, `finalDrive`, `frontSplit` for AWD, `brake` as a force multiplier and `steeringLock` in radians. Per-car `suspension` overrides accept `frontSpring`, `rearSpring`, `frontAntiRoll` and `rearAntiRoll` in N/m, plus `compression` and `rebound` in N·s/m. When omitted, the existing mass, weight distribution and suspension frequency determine the default rates.

Press **F8** in game to toggle the developer overlay. It shows speed, RPM, gear, steering, wheel contact, longitudinal slip, compression, longitudinal and lateral force, the fixed timestep and frame rate.

## SDK limits

- The release exposes native traction control and a shared service-brake input. Horizon uses wheel slip to modulate that shared pressure for ABS. The current adapter has no independent ABS pressure channels.
- The SDK exposes dry, wet, snow and ice presets at vehicle level. Horizon reads each wheel's contacted surface and scales the vehicle's grip by its load-weighted mix. A split-surface transition therefore shares a tyre curve across the four wheels.
- Horizon supplies its own ratios, final drive, RPM range, and gear-shift timing through the SDK engine force hook. This preserves its seven- and eight-speed cars alongside the SDK's reference six-speed gearbox.
- Visual geometry only collides where the game registers geometry or where it is represented by the graded terrain. The browser smoke test and fixed-rate bench do not establish a 60 FPS guarantee across GPUs, mobile devices, or busy multiplayer races.

See the [official SDK release](https://github.com/WIKKIwk/DrivePhysicsLab/releases/tag/v0.2.0-rc.2) and [Horizon third-party notices](../THIRD_PARTY_NOTICES.md).
