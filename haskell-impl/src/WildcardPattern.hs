module WildcardPattern
    ( OptimizedInstruction(..)
    , OptimizedProgram(..)
    , ProgramAnalysis(..)
    , DeadOperationAnalysis(..)
    , analyzeProgram
    , optimizeProgram
    , calculateReductionFactor
    -- Instruction category constants
    , registerManipulating
    , registerConsuming
    , nonRegisterInstructions
    , r0ManipulatingOnly
    , r1ManipulatingOnly
    , bothRegisterOperations
    , r0ConsumingOnly
    , r1ConsumingOnly
    , deadCodeEquivalentInstructions
    , r0DeadCodeEquivalent
    , r1DeadCodeEquivalent
    -- Internal functions for testing
    , identifyUnusedMemory
    , generateEquivalenceClass
    , instructionSpaceSize
    , findRegisterManipulatingPositions
    , findR0ManipulatingPositions
    , findR1ManipulatingPositions
    -- Output length categories for testing
    , singleCharOutput
    , doubleCharOutput
    -- Human-readable printing
    , prettyPrintOptimizedProgram
    , formatInstruction
    , formatByteRange
    ) where

import TrackedProcessor
import Data.Set (Set)
import qualified Data.Set as Set
import Data.Maybe (mapMaybe)
import qualified Data.Vector.Unboxed as Vector
import Data.List (intercalate, nub, sort)
import Text.Printf (printf)

-- | Core pattern types for program optimization
data OptimizedInstruction = 
    Required Byte           -- Must be exactly this byte value
  | Wildcard                -- Can be any value (0-15)
  | AnyOf [Byte]           -- Can be any value from this specific list
  deriving (Show, Eq)

-- | Optimized program with wildcarding patterns
data OptimizedProgram = OptimizedProgram
    { originalProgram :: [Byte]
    , wildcardPattern :: [OptimizedInstruction]
    , reductionFactor :: Double  -- How much search space was reduced
    , equivalenceClass :: String -- Canonical representation for grouping
    } deriving (Show)

-- | Memory usage classification for enhanced analysis
data MemoryUsageType = 
    InstructionOnly     -- Only accessed as instruction
  | OperandOnly         -- Only accessed as operand
  | MixedUsage          -- Used as both instruction and operand
  | Unused              -- Never accessed
  deriving (Show, Eq)

-- | Enhanced memory analysis results  
data EnhancedMemoryAnalysis = EnhancedMemoryAnalysis
    { memoryUsageTypes :: [MemoryUsageType]  -- Usage type for each of 16 memory positions
    , operandOutputOptimizations :: [(Int, [Byte])]  -- Position and equivalent output-length values
    } deriving (Show, Eq)

-- | Complete analysis results for a program (enhanced)
data ProgramAnalysis = ProgramAnalysis
    { programOriginal :: [Byte]
    , unusedMemoryPositions :: [Int]
    , deadRegisterPositions :: [Int]  
    , registerAnalysis :: DeadOperationAnalysis
    , trackedDevice :: TrackedDevice
    , memoryAnalysis :: EnhancedMemoryAnalysis  -- NEW: Enhanced memory usage analysis
    } deriving (Show)

-- | Detailed register usage breakdown
data DeadOperationAnalysis = DeadOperationAnalysis
    { deadR0Operations :: [Int]     -- Program positions with dead R0 operations
    , deadR1Operations :: [Int]     -- Program positions with dead R1 operations
    , r0ConsumptionStatus :: String -- Human readable status
    , r1ConsumptionStatus :: String -- Human readable status  
    } deriving (Show, Eq)

-- Core instruction categories based on observable effects
registerManipulating :: [Byte]
registerManipulating = [1, 2, 3, 4, 5, 6, 9, 10]
-- Instructions that modify register values but have no direct observable effect
-- 1=ADD, 2=SUB, 3=INC_R0, 4=INC_R1, 5=DEC_R0, 6=DEC_R1, 9=LOAD_R0, 10=LOAD_R1

registerConsuming :: [Byte] 
registerConsuming = [11, 12, 14, 15]
-- Instructions that use register values for observable effects (memory/control flow)
-- 11=STORE_R0, 12=STORE_R1, 14=JZ, 15=JNZ

nonRegisterInstructions :: [Byte]
nonRegisterInstructions = [0, 7, 8, 13]
-- Instructions that don't involve registers at all
-- 0=HALT, 7=NOP, 8=PRINT, 13=JMP

-- Register-specific operation categories
r0ManipulatingOnly :: [Byte]  
r0ManipulatingOnly = [3, 5, 9]
-- Instructions that only manipulate R0: INC_R0, DEC_R0, LOAD_R0

r1ManipulatingOnly :: [Byte]
r1ManipulatingOnly = [4, 6, 10] 
-- Instructions that only manipulate R1: INC_R1, DEC_R1, LOAD_R1

bothRegisterOperations :: [Byte]
bothRegisterOperations = [1, 2]
-- Instructions that manipulate both registers: ADD, SUB

r0ConsumingOnly :: [Byte]
r0ConsumingOnly = [11, 14, 15]
-- Instructions that only consume R0: STORE_R0, JZ, JNZ

r1ConsumingOnly :: [Byte] 
r1ConsumingOnly = [12]
-- Instructions that only consume R1: STORE_R1

-- Derived categories for common use cases
deadCodeEquivalentInstructions :: [Byte]
deadCodeEquivalentInstructions = registerManipulating
-- Candidate register-writing instructions. The pattern classifier must still
-- filter these by which registers are dead and by instruction width before
-- treating any of them as equivalent.

r0DeadCodeEquivalent :: [Byte]
r0DeadCodeEquivalent = r0ManipulatingOnly ++ bothRegisterOperations
-- Raw operations that write R0; safe substitutions still depend on liveness and width.

r1DeadCodeEquivalent :: [Byte] 
r1DeadCodeEquivalent = r1ManipulatingOnly ++ bothRegisterOperations
-- Raw operations that write R1; safe substitutions still depend on liveness and width.

-- | Complete pattern analysis using already-executed TrackedDevice
analyzeProgram :: [Byte] -> TrackedDevice -> ProgramAnalysis
analyzeProgram program device = 
    -- 1. Unused Memory Analysis  
    let unusedMemory = identifyUnusedMemory program device
    
    -- 2. Dead Register Analysis
        (regAnalysis, deadPositions) = analyzeRegisterOperations program device
        
    -- 3. Enhanced Memory Usage Analysis
        memoryUsageAnalysis = analyzeMemoryUsage device
    
    in ProgramAnalysis
        { programOriginal = program
        , unusedMemoryPositions = unusedMemory  
        , deadRegisterPositions = deadPositions
        , registerAnalysis = regAnalysis
        , trackedDevice = device
        , memoryAnalysis = memoryUsageAnalysis
        }

-- | Identify unused memory locations that can be wildcarded
identifyUnusedMemory :: [Byte] -> TrackedDevice -> [Int]
identifyUnusedMemory program device = 
    let -- Consider all 16 memory locations available on the 4917 processor
        allMemoryLocations = [0..15]
        accessedLocs = Set.toList (getAccessedLocations device)
    in filter (`notElem` accessedLocs) allMemoryLocations

-- | Create wildcard pattern from program by marking unused locations  
createMemoryWildcardPattern :: [Byte] -> TrackedDevice -> [Maybe Byte]
createMemoryWildcardPattern program device =
    let unusedPositions = Set.fromList (identifyUnusedMemory program device)
    in map (\(pos, byte) -> if pos `Set.member` unusedPositions 
                           then Nothing  -- Wildcard
                           else Just byte) (zip [0..] program)

-- | Analyze register operations to identify dead code
analyzeRegisterOperations :: [Byte] -> TrackedDevice -> (DeadOperationAnalysis, [Int])
analyzeRegisterOperations program device = 
    let r0Used = getR0WasConsumed device
        r1Used = getR1WasConsumed device
        r0HasCombination = getR0ContainsCombination device
        
        -- Identify all register-manipulating instruction positions
        regOpPositions = findRegisterManipulatingPositions program
        
        -- Classify dead operations based on consumption flags
        deadR0Ops = if not r0Used then findR0ManipulatingPositions program else []
        -- R1 contributes to R0 at a combination, but that contribution is
        -- still dead when R0 is never consumed. Only treat it as live through
        -- the combination when the resulting R0 value is itself consumed.
        r1IsLive = r1Used || (r0HasCombination && r0Used)
        deadR1Ops = if not r1IsLive then findR1ManipulatingPositions program else []
        
        analysis = DeadOperationAnalysis
            { deadR0Operations = deadR0Ops
            , deadR1Operations = deadR1Ops  
            , r0ConsumptionStatus = if r0Used then "Consumed" else "Never Used"
            , r1ConsumptionStatus = if r1Used then "Consumed"
                                   else if r0HasCombination && r0Used then "Used in Combination"
                                   else "Never Used"
            }
            
    in (analysis, deadR0Ops ++ deadR1Ops)

-- | Find all positions of register-manipulating instructions
findRegisterManipulatingPositions :: [Byte] -> [Int]
findRegisterManipulatingPositions program = 
    [pos | (pos, instr) <- zip [0..] program, instr `elem` registerManipulating]

-- | Find R0-specific manipulating instructions  
findR0ManipulatingPositions :: [Byte] -> [Int]
findR0ManipulatingPositions program =
    let r0Manipulating = [1, 2, 3, 5, 9]  -- ADD, SUB, INC R0, DEC R0, LOAD R0
    in [pos | (pos, instr) <- zip [0..] program, instr `elem` r0Manipulating]

-- | Find R1-specific manipulating instructions
findR1ManipulatingPositions :: [Byte] -> [Int] 
findR1ManipulatingPositions program =
    let r1Manipulating = [1, 2, 4, 6, 10]  -- ADD, SUB, INC R1, DEC R1, LOAD R1
    in [pos | (pos, instr) <- zip [0..] program, instr `elem` r1Manipulating]

-- | Analyze memory usage patterns using enhanced tracking
analyzeMemoryUsage :: TrackedDevice -> EnhancedMemoryAnalysis
analyzeMemoryUsage device = 
    let instrLocs = Set.toList (getInstructionLocations device)
        operandLocs = Set.toList (getOperandLocations device)
        mixedLocs = Set.toList (getMixedUsageLocations device)
        instrOnlyLocs = Set.toList (getInstructionOnlyLocations device)
        operandOnlyLocs = Set.toList (getOperandOnlyLocations device)
        
        -- Classify each memory position
        usageTypes = map (classifyPositionUsageType instrLocs operandLocs mixedLocs) [0..15]
        
        -- Identify operand optimization opportunities
        operandOptimizations = findOperandOptimizations device operandOnlyLocs
        
    in EnhancedMemoryAnalysis usageTypes operandOptimizations

-- | Classify a single memory position's usage type
classifyPositionUsageType :: [Int] -> [Int] -> [Int] -> Int -> MemoryUsageType
classifyPositionUsageType instrLocs operandLocs mixedLocs pos
    | pos `elem` mixedLocs = MixedUsage
    | pos `elem` instrLocs = InstructionOnly  
    | pos `elem` operandLocs = OperandOnly
    | otherwise = Unused

-- | Find operand positions that can be optimized by output length
findOperandOptimizations :: TrackedDevice -> [Int] -> [(Int, [Byte])]
findOperandOptimizations device operandOnlyLocs = 
    let program = Vector.toList (getMemory device)
        optimizations = mapMaybe (analyzeOperandPosition program) operandOnlyLocs
    in optimizations

-- | Analyze a specific operand position for optimization opportunities  
analyzeOperandPosition :: [Byte] -> Int -> Maybe (Int, [Byte])
analyzeOperandPosition program pos = 
    if pos > 0 && pos < length program
    then case program !! (pos - 1) of
        8 -> -- PRINT instruction operand
            let currentValue = program !! pos
                currentOutputLength = if currentValue <= 9 then 1 else 2
                equivalentValues = if currentOutputLength == 1 
                                  then singleCharOutput     -- All single-digit outputs
                                  else doubleCharOutput     -- All double-digit outputs
            in Just (pos, equivalentValues)
        _ -> Nothing  -- Other instruction operands aren't easily optimizable
    else Nothing

-- Output length categories for print operand optimization
singleCharOutput :: [Byte]
singleCharOutput = [0..9]

doubleCharOutput :: [Byte] 
doubleCharOutput = [10..15]

-- | Apply optimizations based on analysis results
optimizeProgram :: ProgramAnalysis -> OptimizedProgram
optimizeProgram analysis = 
    let program = programOriginal analysis
        
        -- Always create pattern for full 16-byte memory space using enhanced classification
        wildcardPattern = map (classifyEnhancedMemoryPosition analysis) [0..15]
            
    in OptimizedProgram
        { originalProgram = program
        , wildcardPattern = wildcardPattern  
        , reductionFactor = calculateReductionFactor wildcardPattern
        , equivalenceClass = generateEquivalenceClass wildcardPattern
        }

-- | Enhanced memory position classification using memory usage analysis
classifyEnhancedMemoryPosition :: ProgramAnalysis -> Int -> OptimizedInstruction  
classifyEnhancedMemoryPosition analysis pos 
    | pos >= 16 = error "Invalid memory position"
    | otherwise = 
        let usageType = (memoryUsageTypes (memoryAnalysis analysis)) !! pos
            program = programOriginal analysis
            operandOptimizations = operandOutputOptimizations (memoryAnalysis analysis)
        in case usageType of
            Unused -> Wildcard
            MixedUsage ->
                if pos `elem` deadRegisterPositions analysis &&
                   mixedCellOnlyFeedsDeadLoads analysis pos
                then classifyDeadRegisterPosition analysis pos (program !! pos)
                else Required (program !! pos)
            InstructionOnly -> 
                if pos `elem` deadRegisterPositions analysis 
                then classifyDeadRegisterPosition analysis pos (program !! pos)
                else Required (program !! pos)
            OperandOnly -> 
                case lookup pos operandOptimizations of
                    Just equivalentValues -> AnyOf equivalentValues  -- Optimize by output length
                    Nothing -> Required (program !! pos)            -- Default to required


-- | Classify each program position based on analysis
classifyPosition :: ProgramAnalysis -> (Int, Byte) -> OptimizedInstruction
classifyPosition analysis (pos, originalByte) 
    | pos `elem` unusedMemoryPositions analysis = Wildcard
    | pos `elem` deadRegisterPositions analysis =
        classifyDeadRegisterPosition analysis pos originalByte
    | otherwise = Required originalByte

-- | Generalize a dead register operation only across operations that modify
-- dead registers and preserve the original instruction width. Preserving
-- width keeps every later instruction boundary and operand position fixed.
classifyDeadRegisterPosition :: ProgramAnalysis -> Int -> Byte -> OptimizedInstruction
classifyDeadRegisterPosition analysis pos originalByte
    | originalByte `notElem` registerManipulating = Required originalByte
    | not (modifiedRegisters originalByte `isSubsetOf` deadRegisters) =
        Required originalByte
    | length safeAlternatives <= 1 = Required originalByte
    | otherwise = AnyOf safeAlternatives
  where
    deadRegisters = deadRegistersFor analysis
    safeAlternatives =
        [ opcode
        | opcode <- deadRegisterOpcodes
        , instructionWidth opcode == instructionWidth originalByte
        , modifiedRegisters opcode `isSubsetOf` deadRegisters
        ]

    isSubsetOf xs ys = all (`elem` ys) xs

-- | Registers that the observed execution proves are not consumed. An R1
-- contribution to R0 is also dead when R0 itself is never consumed.
deadRegistersFor :: ProgramAnalysis -> [Int]
deadRegistersFor analysis =
    [0 | r0ConsumptionStatus registerOps == "Never Used"] ++
    [1 | r1ConsumptionStatus registerOps == "Never Used"]
  where
    registerOps = registerAnalysis analysis

-- | The only mixed code/data case generalized so far is the Lean-proved
-- LOAD/PRINT/HALT shape at entry. The opcode cell is also read as LOAD data,
-- but that value is placed in a register which is never consumed before
-- HALT. Other mixed-use cases stay fixed until they have their own proof.
mixedCellOnlyFeedsDeadLoads :: ProgramAnalysis -> Int -> Bool
mixedCellOnlyFeedsDeadLoads analysis position =
    position == 0 &&
    Set.toAscList (getInstructionLocations (trackedDevice analysis)) == [0, 2, 4] &&
    program !! 0 `elem` [9, 10] &&
    program !! 1 == 0 &&
    program !! 2 == 8 &&
    program !! 3 >= 10 && program !! 3 <= 15 &&
    program !! 4 == 0 &&
    0 `elem` deadRegisters && 1 `elem` deadRegisters
  where
    program = programOriginal analysis
    deadRegisters = deadRegistersFor analysis

-- | Silent operations eligible for dead-register substitution. NOP (7) is
-- safe alongside register operations because it preserves the same one-cell
-- instruction boundary without changing memory or producing output.
deadRegisterOpcodes :: [Byte]
deadRegisterOpcodes = [1, 2, 3, 4, 5, 6, 7, 9, 10]

-- | The instruction encoding width in nibbles for register operations.
-- LOAD R0/R1 (9/10) consume an address nibble; the other register operations
-- are one nibble wide.
instructionWidth :: Byte -> Int
instructionWidth opcode
    | opcode == 9 || opcode == 10 = 2
    | otherwise = 1

-- | Registers written by each supported register-manipulating instruction.
modifiedRegisters :: Byte -> [Int]
modifiedRegisters opcode
    | opcode `elem` [1, 2] = [0, 1]
    | opcode `elem` [3, 5, 9] = [0]
    | opcode `elem` [4, 6, 10] = [1]
    | otherwise = []

-- | Calculate search space reduction factor
calculateReductionFactor :: [OptimizedInstruction] -> Double
calculateReductionFactor pattern = 
    let totalOriginalSpace = 16 ^ length pattern :: Integer
        reducedSpace = product (map (toInteger . instructionSpaceSize) pattern)
        reductionFactor = if reducedSpace == 0
            then 1 / 0  -- An empty AnyOf set admits no candidate programs.
            else fromIntegral totalOriginalSpace / fromIntegral reducedSpace
    in reductionFactor

instructionSpaceSize :: OptimizedInstruction -> Int
instructionSpaceSize instruction = case instruction of
    Required _ -> 1      -- Only one valid value
    Wildcard -> 16       -- All 16 values valid  
    AnyOf options -> length (nub (filter (<= 15) options))  -- Distinct valid values

-- | Generate canonical equivalence class representation
generateEquivalenceClass :: [OptimizedInstruction] -> String
generateEquivalenceClass pattern = 
    let classifyInstr instr = case instr of
            Required b -> show b
            Wildcard -> "*"
            AnyOf opts -> "[" ++ concatMap show opts ++ "]"
    in concatMap classifyInstr pattern

-- | Human-readable representation of an OptimizedInstruction
formatInstruction :: Int -> OptimizedInstruction -> String
formatInstruction pos instr = case instr of
    Required b -> 
        let instrName = case b of
                0 -> "HALT"
                1 -> "ADD" 
                2 -> "SUB"
                3 -> "INC_R0"
                4 -> "INC_R1" 
                5 -> "DEC_R0"
                6 -> "DEC_R1"
                7 -> "NOP"
                8 -> "PRINT"
                9 -> "LOAD_R0"
                10 -> "LOAD_R1"
                11 -> "STORE_R0"
                12 -> "STORE_R1"
                13 -> "JMP"
                14 -> "JZ"
                15 -> "JNZ"
                _ -> "DATA"
        in printf "%2d: Required    %s (%d)" pos instrName b
        
    Wildcard -> 
        printf "%2d: Wildcard    Any value (0-15)" pos
        
    AnyOf opts ->
        let description = case opts of
                [0,1,2,3,4,5,6,7,8,9] -> "Single-char output (0-9)"
                [10,11,12,13,14,15] -> "Double-char output (10-15)"
                [1,2,3,4,5,6,9,10] -> "Register operations (dead code)"
                [0,7,8,13] -> "Non-register operations"
                [3,5,9] -> "R0 operations"
                [4,6,10] -> "R1 operations" 
                [1,2] -> "Both-register operations"
                [11,12,14,15] -> "Register-consuming operations"
                _ -> "Custom set: " ++ show opts
            optsList = formatByteRange opts
        in printf "%2d: AnyOf       %s %s" pos description optsList

-- | Human-readable display of an OptimizedProgram
prettyPrintOptimizedProgram :: OptimizedProgram -> String
prettyPrintOptimizedProgram opt = unlines $
    [ "╔══════════════════════════════════════════════════════════════════════════════════════╗"
    , "║                                 OPTIMIZED PROGRAM                                     ║" 
    , "╠══════════════════════════════════════════════════════════════════════════════════════╣"
    , printf "║ Original Program: %-66s ║" (show $ originalProgram opt)
    , printf "║ Equivalence Class: %-65s ║" (equivalenceClass opt)
    , printf "║ Reduction Factor: %.2fx%-58s ║" (reductionFactor opt) ""
    , "╠══════════════════════════════════════════════════════════════════════════════════════╣"
    , "║                              WILDCARD PATTERN (16-byte)                              ║"
    , "╠══════════════════════════════════════════════════════════════════════════════════════╣"
    ] ++ 
    [ printf "║ %s ║" (padRight 84 (formatInstruction i instr)) 
      | (i, instr) <- zip [0..] (wildcardPattern opt)
    ] ++
    [ "╚══════════════════════════════════════════════════════════════════════════════════════╝"
    , ""
    , "OPTIMIZATION SUMMARY:"
    , "• Required:  Must be exact value (critical for program correctness)"
    , "• Wildcard:  Any value 0-15 (unused memory locations)"
    , "• AnyOf:     Any value from specified set (equivalent instructions/operands)"
    , ""
    , printf "Search space reduction: %s → %s programs" 
        (formatLargeNumber $ round $ 16 ** fromIntegral (length $ wildcardPattern opt))
        (formatLargeNumber $ fromIntegral $ product $ map instructionSpaceSize $ wildcardPattern opt)
    ]

-- | Helper function to pad string to specified width
padRight :: Int -> String -> String
padRight width str = take width (str ++ repeat ' ')

-- | Format large numbers with commas for readability
formatLargeNumber :: Integer -> String
formatLargeNumber n = reverse $ intercalate "," $ chunksOf 3 $ reverse $ show n

-- | Split list into chunks of specified size
chunksOf :: Int -> [a] -> [[a]]
chunksOf _ [] = []
chunksOf n xs = take n xs : chunksOf n (drop n xs)

-- | Format a list of bytes with range notation for readability  
formatByteRange :: [Byte] -> String
formatByteRange [] = "[]"
formatByteRange bytes = "[" ++ intercalate ", " (formatRanges (sort bytes)) ++ "]"

-- | Format sorted list of bytes into ranges
formatRanges :: [Byte] -> [String]
formatRanges [] = []
formatRanges (x:xs) = 
    let consecutive = x : takeWhile (\y -> y == x + fromIntegral (length (takeWhile (< y) (x:consecutive)))) xs
        simpleConsecutive = takeConsecutiveSequence [x] xs
        rangeStr = formatSingleRange simpleConsecutive
        remaining = drop (length simpleConsecutive - 1) xs
    in rangeStr : formatRanges remaining

-- | Take a consecutive sequence starting with the given list
takeConsecutiveSequence :: [Byte] -> [Byte] -> [Byte]
takeConsecutiveSequence acc [] = acc
takeConsecutiveSequence acc (y:ys)
    | y == last acc + 1 = takeConsecutiveSequence (acc ++ [y]) ys
    | otherwise = acc

-- | Format a single range of consecutive numbers
formatSingleRange :: [Byte] -> String 
formatSingleRange [] = ""
formatSingleRange [x] = show x
formatSingleRange [x, y] 
    | y == x + 1 = show x ++ "-" ++ show y
    | otherwise = show x ++ ", " ++ show y  
formatSingleRange xs@(x:_)
    | isConsecutive xs = show x ++ "-" ++ show (last xs)
    | otherwise = intercalate ", " (map show xs)
  where
    isConsecutive [] = True
    isConsecutive [_] = True
    isConsecutive (a:b:rest) = (b == a + 1) && isConsecutive (b:rest)
